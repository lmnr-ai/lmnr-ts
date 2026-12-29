import {
  closeSync,
  type Dirent,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import * as zlib from "node:zlib";

import {
  type ClaudeCodeSubagent,
  type CodexRollout,
  type CodexRolloutInfo,
  detectFormat,
  readCodexRolloutInfo,
  type SessionFormat,
} from "@lmnr-ai/agent-sessions";
import { errorMessage } from "@lmnr-ai/types";

import { invalidTrajectorySource } from "../../errors";

export const FORMATS: SessionFormat[] = ["atif", "claude-code", "codex"];

/** Enough to tell a file's format. */
const HEAD_BYTES = 512 * 1024;
const CODEX_SUFFIXES = [".jsonl", ".jsonl.zst"];
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git"]);

export interface Source {
  path: string;
  format: SessionFormat;
  modifiedMs: number;
}

export interface FoundSources {
  sources: Source[];
  /** Files in the directories that hold no trajectory of the format asked. */
  unrecognized: number;
}

const isCompressed = (path: string): boolean => path.endsWith(".zst");

/** Codex can compress the sessions it no longer writes to. */
const decompress = (path: string): Buffer => {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error(`Reading ${path} needs Node.js 22.15 or later`);
  }
  return zlib.zstdDecompressSync(readFileSync(path));
};

export const readText = (path: string): string =>
  (isCompressed(path) ? decompress(path) : readFileSync(path)).toString(
    "utf-8",
  );

/** The start of a file: `bytes` of it, or its first line. */
const readHead = (path: string, bytes: number | "line"): string => {
  if (isCompressed(path)) {
    const text = readText(path);
    return bytes === "line" ? text.split("\n", 1)[0] : text.slice(0, bytes);
  }
  const file = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(bytes === "line" ? 64 * 1024 : bytes);
    const chunks: Buffer[] = [];
    while (true) {
      const length = readSync(file, chunk, 0, chunk.length, null);
      const newline = chunk.subarray(0, length).indexOf("\n");
      const isLast = bytes !== "line" || length === 0 || newline >= 0;
      const end = bytes === "line" && newline >= 0 ? newline : length;
      chunks.push(Buffer.from(chunk.subarray(0, end)));
      if (isLast) {
        return Buffer.concat(chunks).toString("utf-8");
      }
    }
  } finally {
    closeSync(file);
  }
};

/** Where an agent keeps its sessions. */
export const agentFolder = (agent: "claude-code" | "codex"): string =>
  agent === "claude-code"
    ? join(
        process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
        "projects",
      )
    : join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");

const isCandidate = (name: string): boolean =>
  [".json", ...CODEX_SUFFIXES].some((suffix) => name.endsWith(suffix));

/** A file that belongs to another session: it is pushed as part of that one. */
const isSubagent = (path: string, format: SessionFormat): boolean =>
  format === "claude-code"
    ? basename(path).startsWith("agent-")
    : format === "codex" && codexInfo(path)?.parentThreadId !== undefined;

/**
 * The format of a file found in a directory. One that can't be read must not
 * stop the others; only Codex compresses, so that one is still reported.
 */
const formatOf = (path: string): SessionFormat | undefined => {
  try {
    return detectFormat(readHead(path, HEAD_BYTES));
  } catch {
    return isCompressed(path) ? "codex" : undefined;
  }
};

function* walk(directory: string): Generator<string> {
  const entries = readdirSync(directory, { withFileTypes: true }).sort(
    (a: Dirent, b: Dirent) => (a.name < b.name ? -1 : 1),
  );
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        yield* walk(path);
      }
    } else if (entry.isFile() && isCandidate(entry.name)) {
      yield path;
    }
  }
}

/**
 * The trajectories in files and directories. A file named directly must hold
 * one; what a directory has besides them is only counted.
 */
export const findSources = (
  paths: string[],
  { from, sinceMs }: { from?: SessionFormat; sinceMs?: number },
): FoundSources => {
  const found = new Map<string, Source>();
  let unrecognized = 0;
  for (const given of paths) {
    const path = resolve(given);
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats) {
      throw invalidTrajectorySource(`No such file or directory: ${given}`);
    }
    if (!stats.isDirectory()) {
      const format = detectFormat(readHead(path, HEAD_BYTES));
      if (!format || (from && format !== from)) {
        throw invalidTrajectorySource(
          format
            ? `${given} is a ${format} file, not ${from}`
            : `${given} is not ${from ? `a ${from}` : "an ATIF, claude-code or codex"} file`,
        );
      }
      found.set(path, { path, format, modifiedMs: stats.mtimeMs });
      continue;
    }
    for (const file of walk(path)) {
      const modifiedMs = statSync(file).mtimeMs;
      if (sinceMs !== undefined && modifiedMs < sinceMs) {
        continue;
      }
      const format = formatOf(file);
      if (!format || (from && format !== from)) {
        unrecognized += 1;
      } else if (!isSubagent(file, format)) {
        found.set(file, { path: file, format, modifiedMs });
      }
    }
  }
  return { sources: [...found.values()], unrecognized };
};

/** `<session>/subagents/agent-*.jsonl`, each with a `.meta.json`. */
export const readClaudeSubagents = (
  sessionPath: string,
): ClaudeCodeSubagent[] => {
  const directory = join(
    dirname(sessionPath),
    basename(sessionPath, extname(sessionPath)),
    "subagents",
  );
  if (!existsSync(directory)) {
    return [];
  }
  const subagents: ClaudeCodeSubagent[] = [];
  for (const path of walk(directory)) {
    const metaPath = path.replace(/\.jsonl$/, ".meta.json");
    if (path.endsWith(".jsonl") && existsSync(metaPath)) {
      const meta = parseMeta(metaPath);
      const agentId = basename(path, ".jsonl").replace(/^agent-/, "");
      subagents.push({ agentId, text: readText(path), meta });
    }
  }
  return subagents;
};

const parseMeta = (path: string): unknown => {
  try {
    return JSON.parse(readText(path));
  } catch {
    // Without it nothing says which call started the agent.
    return undefined;
  }
};

const codexInfo = (path: string): CodexRolloutInfo | undefined => {
  try {
    return readCodexRolloutInfo(readHead(path, "line"));
  } catch {
    // Pushing it says what is wrong with it.
    return undefined;
  }
};

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;

/** `rollout-<time>-<rollout id>.jsonl` */
const rolloutIdOf = (path: string): string | undefined => {
  const ids = basename(path).match(UUID) ?? [];
  return ids[ids.length - 1];
};

/** The threads a fork comes from: copied history can be a fork's too. */
const forkedFrom = (text: string): string[] =>
  [...text.matchAll(/"forked_from_id":\s*"([^"]+)"/g)].map(([, id]) => id);

interface IndexedRollout {
  path: string;
  rolloutId?: string;
  info: CodexRolloutInfo;
}

/** Finds the rollouts another one refers to, which can be of any day. */
export class CodexRollouts {
  private readonly indexes = new Map<string, IndexedRollout[]>();
  private readonly unreadable = new Map<string, unknown>();

  read(path: string): CodexRollout & { related: CodexRollout[] } {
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
      for (const path of walk(root)) {
        if (!CODEX_SUFFIXES.some((suffix) => path.endsWith(suffix))) {
          continue;
        }
        try {
          const info = readCodexRolloutInfo(readHead(path, "line"));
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
