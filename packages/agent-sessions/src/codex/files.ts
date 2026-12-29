import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { errorMessage } from "@lmnr-ai/types";

import type { AgentFiles, SessionFile } from "../agent-files";
import { filesIn, readFirstLine, readText } from "../files";
import type { ConvertedSession, ConvertOptions } from "../types";
import {
  type CodexRollout,
  type CodexRolloutInfo,
  type CodexSession,
  convertCodexSession,
  readCodexRolloutInfo,
} from "./convert";

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** `rollout-<time>-<rollout id>.jsonl` */
const rolloutIdOf = (path: string): string | undefined => {
  const ids = basename(path).match(UUID) ?? [];
  return ids[ids.length - 1];
};

/** The threads a fork comes from: copied history can be a fork's too. */
const forkedFrom = (text: string): string[] =>
  [...text.matchAll(/"forked_from_id":\s*"([^"]+)"/g)].map(([, id]) => id);

const infoOf = (path: string): CodexRolloutInfo | undefined => {
  try {
    return readCodexRolloutInfo(readFirstLine(path));
  } catch {
    // Converting it says what is wrong with it.
    return undefined;
  }
};

interface IndexedRollout {
  path: string;
  rolloutId?: string;
  info: CodexRolloutInfo;
}

/**
 * A file per thread: `~/.codex/sessions/<date>/rollout-<time>-<id>.jsonl`. A
 * session goes with its subagents' and with what it was forked from, which can
 * be of any day.
 */
export class CodexFiles implements AgentFiles {
  /** Codex can compress the sessions it no longer writes to. */
  readonly suffixes = [".jsonl", ".jsonl.zst"];

  private readonly indexes = new Map<string, IndexedRollout[]>();
  private readonly unreadable = new Map<string, unknown>();

  folder(): string {
    const home = process.env.CODEX_HOME || join(homedir(), ".codex");
    return join(home, "sessions");
  }

  isNamedLikeOwn(path: string): boolean {
    return path.endsWith(".jsonl.zst");
  }

  sessionsIn(file: SessionFile): SessionFile[] {
    return infoOf(file.path)?.parentThreadId === undefined ? [file] : [];
  }

  convert({ path }: SessionFile, options: ConvertOptions): ConvertedSession {
    return convertCodexSession(this.read(path), options);
  }

  private read(path: string): CodexSession {
    const index = this.index(sessionsRoot(path));
    const own = index.find((rollout) => rollout.path === path);
    const related = new Set<IndexedRollout>();
    const pending = own ? [own] : [];
    for (let next = pending.pop(); next; next = pending.pop()) {
      const { info } = next;
      for (const other of index) {
        const isRelated =
          other.info.parentThreadId === info.threadId ||
          (other.rolloutId ?? other.info.threadId) === info.baseRolloutId;
        if (isRelated && other !== own && !related.has(other)) {
          related.add(other);
          pending.push(other);
        }
      }
    }
    const rollout = { text: readText(path), rolloutId: rolloutIdOf(path) };
    const others = [...related].map((other) => ({
      text: readText(other.path),
      rolloutId: other.rolloutId,
    }));
    const infos = [...(own ? [own] : []), ...related].map(({ info }) => info);
    this.checkReadable(path, [rollout, ...others], infos);
    return { ...rollout, related: others };
  }

  /**
   * A stored turn never changes, so one that lacks a subagent or its history
   * must not be pushed. A rollout names the ones it goes with.
   */
  private checkReadable(
    path: string,
    rollouts: CodexRollout[],
    infos: CodexRolloutInfo[],
  ): void {
    // A session always has the ids of its own threads and of those it was forked
    // from, so for a file of one only `baseRolloutId` says that it is needed.
    const ownThreads = new Set(
      infos.flatMap((info, i) =>
        i === 0 || !info.parentThreadId
          ? [info.threadId, ...forkedFrom(rollouts[i].text)]
          : [],
      ),
    );
    for (const [other, error] of this.unreadable) {
      if (other === path) {
        continue;
      }
      const rolloutId = rolloutIdOf(other);
      // A reverted thread's file has the thread's id and its own.
      const ids = basename(other).match(UUID) ?? [];
      if (
        infos.some((info) => rolloutId && info.baseRolloutId === rolloutId) ||
        ids.some(
          (id) =>
            !ownThreads.has(id) &&
            rollouts.some(({ text }) => text.includes(id)),
        )
      ) {
        throw new Error(
          `It refers to ${other}, which can't be read: ${errorMessage(error)}`,
        );
      }
    }
  }

  private index(root: string): IndexedRollout[] {
    let index = this.indexes.get(root);
    if (!index) {
      index = [];
      for (const path of filesIn(root, this.suffixes)) {
        try {
          const info = readCodexRolloutInfo(readFirstLine(path));
          if (info) {
            index.push({ path, rolloutId: rolloutIdOf(path), info });
          } else if (basename(path).startsWith("rollout-")) {
            // Empty or half-written. Files of other formats can be here too.
            throw new Error("it doesn't start with a session_meta line");
          }
        } catch (error) {
          this.unreadable.set(path, error);
        }
      }
      this.indexes.set(root, index);
    }
    return index;
  }
}

/** Codex files sessions by day: `sessions/2026/12/29/rollout-….jsonl`. */
const sessionsRoot = (path: string): string => {
  const directory = dirname(path);
  return /[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}$/.test(directory)
    ? resolve(directory, "../../..")
    : directory;
};
