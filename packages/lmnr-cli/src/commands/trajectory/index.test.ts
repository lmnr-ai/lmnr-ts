import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";

import { LaminarApiError } from "@lmnr-ai/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleTrajectoryPush, type TrajectoryPushOpts } from "./index";
import { parseSince } from "./since";

const { upload, resolveAuth } = vi.hoisted(() => ({
  upload: vi.fn(),
  resolveAuth: vi.fn(),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));
vi.mock("../../auth/resolve", () => ({ resolveAuth }));
vi.mock("../../auth/client", () => ({
  buildLaminarClient: () => ({
    trajectories: { upload },
    cli: {
      listProjects: () => [{ id: "p1", name: "app", workspaceName: "ws" }],
    },
  }),
}));

const HOUR_MS = 60 * 60 * 1000;
const CHILD = "01a2c28a-7782-7891-ba14-76afbb5cc5f2";
const PARENT = "01a2c28a-62ad-7f00-a8ac-42af4e2d7586";

let home: string;
let out: ReturnType<typeof vi.spyOn>;

const write = (path: string, content: string | Buffer, ageMs = 0): string => {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  const time = new Date(Date.now() - ageMs);
  utimesSync(file, time, time);
  return file;
};

const claudeSession = (id: string, turns = 1): string =>
  Array.from({ length: turns }, (_, turn) =>
    [
      { type: "user", message: { role: "user", content: `prompt ${turn}` } },
      {
        type: "assistant",
        message: {
          id: `m${turn}`,
          role: "assistant",
          model: "claude-opus-5-6",
          content: [{ type: "text", text: "answer" }],
          stop_reason: "end_turn",
        },
      },
    ].map((row, index) => ({
      ...row,
      uuid: `${id}-${turn}-${index}`,
      sessionId: id,
      cwd: "/work/app",
      timestamp: new Date(Date.UTC(2026, 0, 1, turn, index)).toISOString(),
    })),
  )
    .flat()
    .map((row) => `${JSON.stringify(row)}\n`)
    .join("");

const codexSession = (id: string, meta: object = {}): string =>
  [
    ["session_meta", { id, cwd: "/work/api", ...meta }],
    ["event_msg", { type: "task_started", turn_id: `turn-${id}` }],
    [
      "response_item",
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Go" }],
      },
    ],
    [
      "response_item",
      {
        type: "function_call",
        call_id: "c1",
        name: "spawn_agent",
        arguments: "{}",
      },
    ],
    [
      "response_item",
      {
        type: "function_call_output",
        call_id: "c1",
        output: JSON.stringify({ agent_id: CHILD }),
      },
    ],
    ["event_msg", { type: "task_complete", turn_id: `turn-${id}` }],
  ]
    .map(([type, payload]) => ({
      timestamp: "2026-01-01T00:00:00Z",
      type,
      payload,
    }))
    .map((row) => `${JSON.stringify(row)}\n`)
    .join("");

const ATIF = JSON.stringify({ schema_version: "ATIF-v1.8", steps: [] });

const push = async (
  paths: string[],
  opts: TrajectoryPushOpts = {},
  // biome-ignore lint/suspicious/noExplicitAny: parsed command output
): Promise<any> => {
  await handleTrajectoryPush(paths, { json: true, ...opts });
  const calls = out.mock.calls;
  return JSON.parse(calls[calls.length - 1][0] as string);
};

/** What the server got, over all requests. */
// biome-ignore lint/suspicious/noExplicitAny: parsed trajectories
const sent = (): any[] => upload.mock.calls.flatMap(([batch]) => batch);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "trajectory-push-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
  vi.stubEnv("CODEX_HOME", join(home, "codex"));
  out = vi.spyOn(console, "log").mockImplementation(() => undefined);
  resolveAuth.mockResolvedValue({ projectId: "p1" });
  upload.mockReset();
  upload.mockImplementation(async (batch: unknown[]) =>
    batch.map((_, index) => ({ index, status: "imported", traceId: "t" })),
  );
});

afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("trajectory push with paths", () => {
  it("takes every format in a directory and counts the rest", async () => {
    write("in/a.json", ATIF);
    write("in/deep/b.jsonl", claudeSession("s1"));
    write("in/c.jsonl", codexSession(PARENT));
    write("in/package.json", "{}");
    write("in/notes.md", ATIF);
    const result = await push([join(home, "in")]);
    expect(result.unrecognizedFiles).toBe(1);
    expect(
      result.trajectories.map((t: { format: string }) => t.format).sort(),
    ).toEqual(["atif", "claude-code", "codex"]);
    // The server reads ATIF files itself.
    expect(sent()).toContain(ATIF);
    const only = await push([join(home, "in")], { from: "codex" });
    expect(only.trajectories).toHaveLength(1);
  });

  it("fails on a named file it can't read", async () => {
    const other = write("package.json", "{}");
    await expect(push([other])).rejects.toMatchObject({
      code: "invalid_trajectory_source",
    });
    const session = write("s1.jsonl", claudeSession("s1"));
    await expect(push([session], { from: "codex" })).rejects.toThrow(
      "is a claude-code file, not codex",
    );
    await expect(push([join(home, "nope")])).rejects.toThrow("No such file");
    await expect(push([session], { since: "1d" })).rejects.toThrow("--since");
    expect(upload).not.toHaveBeenCalled();
  });

  it("sends nothing in a dry run, and needs no login for it", async () => {
    resolveAuth.mockRejectedValue(new Error("Not authenticated"));
    const session = write("s1.jsonl", claudeSession("s1", 2));
    const result = await push([session], { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.trajectories).toMatchObject([
      { trajectoryId: "s1", turnId: "s1-0-0", status: "ready" },
      { trajectoryId: "s1", turnId: "s1-1-0", status: "ready" },
    ]);
    expect(upload).not.toHaveBeenCalled();
  });

  it("reports each trace, and fails when one wasn't stored", async () => {
    upload.mockResolvedValue([
      { index: 1, status: "invalid", error: "no steps" },
      { index: 0, turnId: "a", status: "already_present", traceId: "t" },
      { index: 0, turnId: "b", status: "imported", traceId: "u" },
    ]);
    const paths = [
      write("a.jsonl", claudeSession("s1", 2)),
      write("b.json", ATIF),
    ];
    const { trajectories } = await push(paths);
    expect(trajectories).toMatchObject([
      { path: paths[1], status: "invalid", error: "no steps" },
      { path: paths[0], turnId: "a", status: "already_present" },
      { path: paths[0], turnId: "b", status: "imported" },
    ]);
    expect(process.exitCode).toBe(27);
    await expect(
      handleTrajectoryPush(paths, { json: false }),
    ).rejects.toMatchObject({ code: "trajectories_failed", exitCode: 27 });
  });

  it("tries again when the server is down, not when it refuses", async () => {
    const path = write("a.json", ATIF);
    upload.mockRejectedValueOnce(new LaminarApiError(503, "busy"));
    upload.mockRejectedValueOnce(new TypeError("fetch failed"));
    const { trajectories } = await push([path]);
    expect(trajectories).toMatchObject([{ status: "imported" }]);
    expect(upload).toHaveBeenCalledTimes(3);

    upload.mockReset();
    upload.mockRejectedValue(new LaminarApiError(403, "Data limit exceeded"));
    await expect(push([path])).rejects.toThrow("Data limit exceeded");
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("splits a large push into requests", async () => {
    const large = JSON.stringify({
      schema_version: "ATIF-v1.8",
      notes: "x".repeat(5 * 1024 * 1024),
    });
    const paths = [0, 1, 2].map((i) => write(`${i}.json`, large));
    const huge = write("huge.json", large.repeat(6));
    const { trajectories } = await push([...paths, huge]);
    expect(upload).toHaveBeenCalledTimes(3);
    const failures = trajectories.filter(
      (t: { status: string }) => t.status === "failed",
    );
    expect(failures).toMatchObject([
      { path: huge, error: expect.stringContaining("Too large") },
    ]);
  });
});

describe("trajectory push of an agent's sessions", () => {
  it("needs an agent when there is no path", async () => {
    await expect(push([])).rejects.toThrow("Nothing to push");
    await expect(push([], { from: "atif" })).rejects.toThrow("Nothing to push");
    await expect(push([], { from: "codex" })).rejects.toThrow(
      "No codex sessions",
    );
  });

  it("takes the sessions of the last week, with their subagents", async () => {
    const claude = "claude/projects/-work-app";
    write(`${claude}/s1.jsonl`, claudeSession("s1"));
    write(`${claude}/s1/subagents/agent-a.jsonl`, claudeSession("s1"));
    write(`${claude}/s1/subagents/agent-a.meta.json`, "{}");
    write(`${claude}/old.jsonl`, claudeSession("old"), 8 * 24 * HOUR_MS);
    const yes = { from: "claude-code" as const, yes: true };
    expect((await push([], yes)).trajectories).toHaveLength(1);
    expect((await push([], { ...yes, since: "2w" })).trajectories).toHaveLength(
      2,
    );
    await expect(push([], { ...yes, since: "soon" })).rejects.toThrow(
      "Invalid --since",
    );
  });

  it("finds a Codex subagent of another day, compressed or not", async () => {
    write(
      `codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00-${PARENT}.jsonl`,
      codexSession(PARENT),
    );
    write(
      `codex/sessions/2026/12/30/rollout-2026-12-30T10-00-00-${CHILD}.jsonl.zst`,
      zstdCompressSync(codexSession(CHILD, { parent_thread_id: PARENT })),
    );
    const { trajectories } = await push([], { from: "codex", yes: true });
    // It is part of its parent, not a session of its own.
    expect(trajectories).toHaveLength(1);
    const [session] = sent();
    expect(session.trajectory_id).toBe(PARENT);
    expect(session.subagent_trajectories[0].trajectory_id).toBe(CHILD);
  });

  it("reports a session it can't read and pushes the others", async () => {
    const day = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";
    write(`${day}-${PARENT}.jsonl`, codexSession(PARENT));
    const other = CHILD.replace("01a2", "ffff");
    const broken = write(`${day}-${other}.jsonl.zst`, "not compressed");
    const { trajectories } = await push([], { from: "codex", yes: true });
    expect(trajectories).toMatchObject([
      { status: "imported" },
      { path: broken, status: "failed" },
    ]);
  });

  it("does not push a session without a subagent it can't read", async () => {
    const day = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";
    const parent = write(`${day}-${PARENT}.jsonl`, codexSession(PARENT));
    const child = write(`${day}-${CHILD}.jsonl.zst`, "not compressed");
    const { trajectories } = await push([parent]);
    expect(trajectories).toMatchObject([{ path: parent, status: "failed" }]);
    expect(trajectories[0].error).toContain(child);
    expect(upload).not.toHaveBeenCalled();
  });

  it.each(["", '{"type":"session_me'])(
    "does not push a session without a subagent that starts with '%s'",
    async (text) => {
      const day = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";
      const parent = write(`${day}-${PARENT}.jsonl`, codexSession(PARENT));
      const child = write(`${day}-${CHILD}.jsonl`, text);
      const { trajectories } = await push([parent]);
      expect(trajectories).toMatchObject([{ path: parent, status: "failed" }]);
      expect(trajectories[0].error).toContain(child);
      expect(upload).not.toHaveBeenCalled();
    },
  );

  it("does not push an older file of a subagent it can't read", async () => {
    const day = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";
    const parent = write(`${day}-${PARENT}.jsonl`, codexSession(PARENT));
    write(
      `${day}-${CHILD}.jsonl`,
      codexSession(CHILD, { parent_thread_id: PARENT }),
    );
    // A reverted thread goes on in a file with an id of its own.
    const revert = CHILD.replace("01a2", "ffff");
    const broken = write(`${day}-${CHILD}-${revert}.jsonl.zst`, "broken");
    const { trajectories } = await push([parent]);
    expect(trajectories).toMatchObject([{ path: parent, status: "failed" }]);
    expect(trajectories[0].error).toContain(broken);
    expect(upload).not.toHaveBeenCalled();
  });

  it("minds an unreadable file of its own thread only as its history", async () => {
    const day = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";
    const revert = CHILD.replace("01a2", "ffff");
    const broken = write(`${day}-${PARENT}-${revert}.jsonl.zst`, "broken");
    const parent = write(`${day}-${PARENT}.jsonl`, codexSession(PARENT));
    expect((await push([parent])).trajectories).toMatchObject([
      { status: "imported" },
    ]);
    const history_base = { thread_id: revert };
    write(`${day}-${PARENT}.jsonl`, codexSession(PARENT, { history_base }));
    const { trajectories } = await push([parent]);
    expect(trajectories).toMatchObject([{ status: "failed" }]);
    expect(trajectories[0].error).toContain(broken);
  });

  it("pushes a fork that has its history without the thread it is of", async () => {
    const day = "codex/sessions/2026/12/29/rollout-2026-12-29T10-00-00";
    const revert = CHILD.replace("01a2", "ffff");
    write(`${day}-${CHILD}.jsonl.zst`, "broken");
    write(`${day}-${CHILD}-${revert}.jsonl.zst`, "broken");
    const forked_from_id = CHILD;
    const fork = write(
      `${day}-${PARENT}.jsonl`,
      codexSession(PARENT, { forked_from_id }),
    );
    expect((await push([fork])).trajectories).toMatchObject([
      { status: "imported" },
    ]);
    // One that only says where its history is does need it.
    const history_base = { thread_id: CHILD };
    write(
      `${day}-${PARENT}.jsonl`,
      codexSession(PARENT, { forked_from_id, history_base }),
    );
    expect((await push([fork])).trajectories).toMatchObject([
      { status: "failed" },
    ]);
  });

  it("asks first, so without a terminal it needs --yes", async () => {
    write("claude/projects/p/s1.jsonl", claudeSession("s1", 2));
    const pushed = push([], { from: "claude-code" });
    await expect(pushed).rejects.toMatchObject({
      code: "confirmation_required",
    });
    await expect(pushed).rejects.toThrow(/1 session with 2 turns/);
    await expect(pushed).rejects.toThrow("/work/app (1 session)");
    await expect(pushed).rejects.toThrow("to project ws / app (p1)");
    expect(upload).not.toHaveBeenCalled();
  });

  it("leaves out a turn in progress until the session is idle", async () => {
    const running = `${claudeSession("s1")}${claudeSession("s1", 2)
      .split("\n")[2]
      .replace('"s1-1-0"', '"next"')}\n${JSON.stringify({
      type: "assistant",
      uuid: "a",
      sessionId: "s1",
      timestamp: "2026-01-01T03:00:00Z",
      message: {
        id: "m9",
        role: "assistant",
        content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
        stop_reason: "tool_use",
      },
    })}\n`;
    const path = write("s1.jsonl", running);
    const statuses = async () =>
      (await push([path], { dryRun: true })).trajectories.map(
        (t: { status: string }) => t.status,
      );
    expect(await statuses()).toEqual(["ready", "unfinished"]);
    write("s1.jsonl", running, 2 * HOUR_MS);
    expect(await statuses()).toEqual(["ready", "ready"]);
  });
});

describe("parseSince", () => {
  it("reads ages and dates", () => {
    const now = Date.UTC(2026, 11, 29);
    expect(parseSince("12h", now)).toBe(now - 12 * HOUR_MS);
    expect(parseSince("2w", now)).toBe(now - 14 * 24 * HOUR_MS);
    expect(parseSince("2026-12-01", now)).toBe(Date.UTC(2026, 11, 1));
    expect(parseSince("7", now)).toBeNull();
    expect(parseSince("2026-99-99", now)).toBeNull();
  });
});
