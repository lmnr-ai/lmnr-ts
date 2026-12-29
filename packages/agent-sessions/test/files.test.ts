import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT_NAMES } from "../src";
import { openAgents } from "../src/node";
import type { AgentName, ConvertedSession } from "../src/types";
import { at, jsonl, PRODUCER } from "./helpers";

const PARENT = "01a2c28a-62ad-7f00-a8ac-42af4e2d7586";
const CHILD = "01a2c28a-7782-7891-ba14-76afbb5cc5f2";
/** A reverted thread goes on in a file with an id of its own. */
const REVERT = "ffffc28a-7782-7891-ba14-76afbb5cc5f2";

let home: string;

const write = (path: string, content: string): string => {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, new Date(0), new Date(0));
  return file;
};

const convert = (agent: AgentName, path: string): ConvertedSession =>
  openAgents()[agent].convert({ path, modifiedMs: 0 }, { producer: PRODUCER });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agent-files-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
  vi.stubEnv("CODEX_HOME", join(home, "codex"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("knows the files of every agent", () => {
  expect(Object.keys(openAgents()).sort()).toEqual(AGENT_NAMES);
});

describe("ClaudeCodeFiles", () => {
  const transcript = (blocks: object[], row: object = {}): string =>
    jsonl(
      [
        { type: "user", message: { role: "user", content: "Look" } },
        {
          type: "assistant",
          message: { id: "m1", role: "assistant", content: blocks },
        },
      ].map((message, index) => ({
        ...message,
        uuid: `u${index}`,
        sessionId: "s1",
        timestamp: at(index),
        ...row,
      })),
    );

  it("reads a session with its subagents", () => {
    const call = { type: "tool_use", id: "t1", name: "Agent", input: {} };
    const session = write("claude/projects/p/s1.jsonl", transcript([call]));
    const agent = write(
      "claude/projects/p/s1/subagents/agent-a1.jsonl",
      transcript([{ type: "text", text: "Found" }], { isSidechain: true }),
    );
    const files = openAgents()["claude-code"];
    expect(files.folder()).toBe(join(home, "claude/projects"));
    const file = { path: session, modifiedMs: 0 };
    expect(files.sessionsIn(file)).toEqual([file]);
    expect(files.sessionsIn({ path: agent, modifiedMs: 0 })).toEqual([]);

    const subagents = () =>
      convert("claude-code", session).trajectory?.subagent_trajectories;
    // Nothing says yet which call started it.
    expect(subagents()).toBeUndefined();
    write(
      "claude/projects/p/s1/subagents/agent-a1.meta.json",
      '{"toolUseId":"t1"}',
    );
    expect(subagents()).toMatchObject([{ trajectory_id: "a1" }]);
  });
});

describe("CodexFiles", () => {
  const DAY = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";

  const rollout = (id: string, meta: object = {}): string => {
    const content = [{ type: "input_text", text: "Go" }];
    const call = { call_id: "c1", name: "spawn_agent", arguments: "{}" };
    const output = JSON.stringify({ agent_id: CHILD });
    return jsonl(
      [
        ["session_meta", { id, ...meta }],
        ["event_msg", { type: "task_started", turn_id: `turn-${id}` }],
        ["response_item", { type: "message", role: "user", content }],
        ["response_item", { type: "function_call", ...call }],
        [
          "response_item",
          { type: "function_call_output", call_id: "c1", output },
        ],
      ].map(([type, payload]) => ({ timestamp: at(0), type, payload })),
    );
  };

  it("reads a session with a subagent of another day", () => {
    const parent = write(`${DAY}-${PARENT}.jsonl`, rollout(PARENT));
    const child = write(
      `codex/sessions/2026/12/30/rollout-2026-12-30T10-00-00-${CHILD}.jsonl`,
      rollout(CHILD, { parent_thread_id: PARENT }),
    );
    const files = openAgents().codex;
    expect(files.folder()).toBe(join(home, "codex/sessions"));
    expect(files.sessionsIn({ path: parent, modifiedMs: 0 })).toHaveLength(1);
    expect(files.sessionsIn({ path: child, modifiedMs: 0 })).toEqual([]);
    const { trajectory } = convert("codex", parent);
    expect(trajectory?.subagent_trajectories).toMatchObject([
      { trajectory_id: CHILD },
    ]);
  });

  it.each([
    [`${CHILD}.jsonl.zst`, "not compressed"],
    [`${CHILD}.jsonl`, ""],
    [`${CHILD}.jsonl`, '{"type":"session_me'],
  ])("refuses a session whose subagent %s holds '%s'", (name, text) => {
    const parent = write(`${DAY}-${PARENT}.jsonl`, rollout(PARENT));
    const child = write(`${DAY}-${name}`, text);
    expect(() => convert("codex", parent)).toThrow(child);
  });

  it("does not take an older file of a subagent it can't read", () => {
    const parent = write(`${DAY}-${PARENT}.jsonl`, rollout(PARENT));
    const meta = { parent_thread_id: PARENT };
    write(`${DAY}-${CHILD}.jsonl`, rollout(CHILD, meta));
    const broken = write(`${DAY}-${CHILD}-${REVERT}.jsonl.zst`, "broken");
    expect(() => convert("codex", parent)).toThrow(broken);
  });

  it("minds an unreadable file of its own thread only as its history", () => {
    const broken = write(`${DAY}-${PARENT}-${REVERT}.jsonl.zst`, "broken");
    const session = write(`${DAY}-${PARENT}.jsonl`, rollout(PARENT));
    expect(convert("codex", session).turns).toHaveLength(1);
    const history_base = { thread_id: REVERT };
    write(`${DAY}-${PARENT}.jsonl`, rollout(PARENT, { history_base }));
    expect(() => convert("codex", session)).toThrow(broken);
  });

  it("reads a fork that has its history without the thread it is of", () => {
    write(`${DAY}-${CHILD}.jsonl.zst`, "broken");
    write(`${DAY}-${CHILD}-${REVERT}.jsonl.zst`, "broken");
    const forked_from_id = CHILD;
    const path = `${DAY}-${PARENT}.jsonl`;
    const fork = write(path, rollout(PARENT, { forked_from_id }));
    expect(convert("codex", fork).turns).toHaveLength(1);
    // One that only says where its history is does need it.
    const history_base = { thread_id: CHILD };
    write(path, rollout(PARENT, { forked_from_id, history_base }));
    expect(() => convert("codex", fork)).toThrow("can't be read");
  });
});
