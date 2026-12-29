import { describe, expect, it } from "vitest";

import { convertClaudeCodeSession } from "../src";
import { lastOf } from "../src/json";
import type { ConvertedSession } from "../src/types";
import {
  agentSteps,
  at,
  jsonl,
  PRODUCER,
  seconds,
  trajectoryOf,
  turnIds,
} from "./helpers";

type Row = Record<string, unknown>;

/** Writes rows the way Claude Code does: each names the one before it. */
class Session {
  readonly rows: Row[] = [];
  private count = 0;

  constructor(
    readonly id = "session-1",
    private readonly prefix = "r",
  ) {}

  add(second: number, row: Row): string {
    this.count += 1;
    const uuid = `${this.prefix}${this.count}`;
    const parentUuid = lastOf(this.rows)?.uuid ?? null;
    this.rows.push({
      parentUuid,
      uuid,
      timestamp: at(second),
      sessionId: this.id,
      version: "2.1.358",
      cwd: "/work/app",
      gitBranch: "main",
      isSidechain: false,
      ...row,
    });
    return uuid;
  }

  user(second: number, content: unknown, row: Row = {}): string {
    return this.add(second, {
      type: "user",
      message: { role: "user", content },
      ...row,
    });
  }

  result(second: number, id: string, content: unknown, row: Row = {}): string {
    const { is_error, ...rest } = row;
    return this.user(
      second,
      [{ type: "tool_result", tool_use_id: id, content, is_error }],
      rest,
    );
  }

  assistant(second: number, id: string, block: Row, message: Row = {}): string {
    return this.add(second, {
      type: "assistant",
      effort: "medium",
      message: {
        id,
        role: "assistant",
        model: "claude-opus-5-6",
        content: [block],
        stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn",
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 5,
          output_tokens: 20,
          output_tokens_details: { thinking_tokens: 7 },
        },
        ...message,
      },
    });
  }

  tools(second: number, names: string[]): void {
    const tools = names.map((name) => ({ name, input_schema: {} }));
    this.snapshot(second, { tools });
  }

  snapshot(second: number, values: Row): void {
    this.add(second, {
      type: "attachment",
      attachment: { type: "prompt_snapshot", ...values },
    });
  }
}

const text = (value: string): Row => ({ type: "text", text: value });
const call = (id: string, name: string, input: unknown = {}): Row => ({
  type: "tool_use",
  id,
  name,
  input,
});

const convert = (
  session: Session,
  options: {
    mayGrow?: boolean;
    subagents?: Parameters<typeof convertClaudeCodeSession>[0]["subagents"];
  } = {},
): ConvertedSession =>
  convertClaudeCodeSession(
    { text: jsonl(session.rows), subagents: options.subagents },
    { producer: PRODUCER, mayGrow: options.mayGrow },
  );

const twoTurns = (): Session => {
  const session = new Session();
  session.user(0, "Run the tests");
  session.assistant(2, "m1", { type: "thinking", thinking: "Let me see" });
  session.assistant(3, "m1", call("t1", "Bash", { command: "npm test" }));
  session.result(4, "t1", "ok");
  // The second block of the same message, after the first one's result.
  session.assistant(5, "m1", call("t2", "Bash", { command: "ls nope" }));
  session.result(6, "t2", "No such file", { is_error: true });
  session.assistant(8, "m2", text("All pass"));
  session.user(100, "Thanks");
  session.assistant(101, "m3", text("Sure"));
  return session;
};

describe("convertClaudeCodeSession", () => {
  it("marks a turn per prompt, by the prompt's id", () => {
    const result = convert(twoTurns());
    const trajectory = trajectoryOf(result);
    expect(trajectory).toMatchObject({
      session_id: "session-1",
      trajectory_id: "session-1",
      agent: { name: "claude-code", version: "2.1.358" },
      extra: { cwd: "/work/app", git_branch: "main" },
    });
    expect(turnIds(trajectory)).toEqual(["r1", "r8"]);
    expect(result.turns.map((turn) => turn.prompt)).toEqual([
      "Run the tests",
      "Thanks",
    ]);
  });

  it("joins the rows of one message into one model call", () => {
    const [first, second] = agentSteps(trajectoryOf(convert(twoTurns())));
    expect(first).toMatchObject({
      model_name: "anthropic/claude-opus-5-6",
      reasoning_effort: "medium",
      reasoning_content: "Let me see",
      metrics: {
        prompt_tokens: 115,
        completion_tokens: 20,
        cached_tokens: 100,
        extra: { lmnr: { cache_creation_tokens: 5, reasoning_tokens: 7 } },
      },
      extra: { lmnr: { response_id: "m1", finish_reason: "tool_use" } },
    });
    expect(first.tool_calls?.map((c) => c.tool_call_id)).toEqual(["t1", "t2"]);
    expect(first.observation?.results).toMatchObject([
      { source_call_id: "t1", content: "ok" },
      {
        source_call_id: "t2",
        extra: {
          lmnr: { status: "error", error: { message: "No such file" } },
        },
      },
    ]);
    // From when its last input arrived to its last row.
    const times = [first, second].map((step) => [
      seconds(step.extra?.lmnr?.start_time),
      seconds(step.extra?.lmnr?.end_time),
    ]);
    expect(times).toEqual([
      [0, 5],
      [6, 8],
    ]);
  });

  it("leaves out a last turn the agent may still be on", () => {
    const session = twoTurns();
    session.user(200, "One more");
    session.assistant(201, "m4", call("t3", "Bash"));
    const growing = convert(session, { mayGrow: true });
    expect(growing.unfinishedTurn).toBe(true);
    expect(growing.turns).toHaveLength(2);
    expect(turnIds(trajectoryOf(growing))).toEqual(["r1", "r8"]);
    // Nobody will finish it anymore.
    expect(convert(session).turns).toHaveLength(3);
  });

  it("waits for background agents before a turn is over", () => {
    const session = new Session();
    session.user(0, "Look around");
    session.assistant(1, "m1", call("t1", "Agent"));
    session.result(2, "t1", "launched", {
      toolUseResult: { isAsync: true, agentId: "a1" },
    });
    session.assistant(3, "m2", text("Started"));
    expect(convert(session, { mayGrow: true }).unfinishedTurn).toBe(true);
    session.user(
      9,
      "<task-notification><task-id>a1</task-id></task-notification>",
      { origin: { kind: "task-notification" } },
    );
    session.assistant(10, "m3", text("Found it"));
    const result = convert(session, { mayGrow: true });
    // The report is part of the turn that asked for it.
    expect(result.unfinishedTurn).toBe(false);
    expect(result.turns).toHaveLength(1);
  });

  it("has a turn that the user interrupted or went on from", () => {
    const session = twoTurns();
    session.user(200, "Wait");
    session.assistant(201, "m4", call("t3", "Bash"));
    session.result(202, "t3", "Rejected", { is_error: true });
    session.user(203, [text("[Request interrupted by user for tool use]")]);
    expect(convert(session, { mayGrow: true }).turns).toHaveLength(3);
    session.user(204, "Something else");
    const result = convert(session, { mayGrow: true });
    expect(result.turns).toHaveLength(3);
    expect(result.unfinishedTurn).toBe(false);
  });

  it("does not take commands that call no model for turns", () => {
    const session = twoTurns();
    session.user(110, "<command-name>/clear</command-name>");
    session.user(111, "<local-command-stdout></local-command-stdout>");
    session.user(120, "Go on");
    session.assistant(121, "m4", text("Done"));
    expect(turnIds(trajectoryOf(convert(session)))).toHaveLength(3);
  });

  it("writes the input after a compaction out", () => {
    const session = twoTurns();
    const kept = lastOf(session.rows)?.uuid;
    session.add(110, {
      type: "system",
      subtype: "compact_boundary",
      compactMetadata: { preservedMessages: { uuids: [kept] } },
    });
    session.user(110, "Summary so far", { isCompactSummary: true });
    session.user(120, "Go on");
    session.assistant(121, "m4", text("Done"));
    const { steps } = trajectoryOf(convert(session));
    expect(steps[steps.length - 3]).toMatchObject({
      source: "system",
      observation: { results: [{ content: "Summary so far" }] },
      extra: {
        context_management: { type: "compaction", boundary: "replace" },
      },
    });
    expect(lastOf(steps)?.extra?.lmnr?.input_messages).toEqual([
      { role: "user", content: "Summary so far" },
      { role: "assistant", content: "Sure" },
      { role: "user", content: "Go on" },
    ]);
  });

  it("forgets what the user rewound", () => {
    const session = twoTurns();
    // As a reply to the end of the first turn.
    session.user(200, "Thanks a lot", { parentUuid: "r7" });
    session.assistant(201, "m4", text("Welcome"));
    session.user(210, "Bye");
    session.assistant(211, "m5", text("Bye"));
    const steps = agentSteps(trajectoryOf(convert(session)));
    const inputs = steps.map((step) => step.extra?.lmnr?.input_messages);
    expect(inputs.slice(0, 3)).toEqual([undefined, undefined, undefined]);
    expect(inputs[3]?.map(({ role, content }) => [role, content])).toEqual([
      ["user", "Run the tests"],
      ["assistant", ""],
      ["tool", "ok"],
      ["tool", "No such file"],
      ["assistant", "All pass"],
      ["user", "Thanks a lot"],
    ]);
    expect(inputs[4]).toBeUndefined();
  });

  it("only has a fork's own turns, after the history it copied", () => {
    const fork = new Session("session-2", "f");
    fork.add(300, { type: "queue-operation", uuid: undefined });
    fork.rows.push(
      ...twoTurns().rows.map((row) => ({ ...row, sessionId: "session-2" })),
    );
    fork.user(301, "And now?");
    fork.assistant(302, "m9", text("Now this"));
    const result = convert(fork);
    const { steps, trajectory_id } = trajectoryOf(result);
    expect(trajectory_id).toBe("session-2");
    expect(result.turns.map((turn) => turn.prompt)).toEqual(["And now?"]);
    const copied = steps.map((step) => step.is_copied_context === true);
    expect(copied.lastIndexOf(true)).toBe(steps.length - 3);
    expect(copied.indexOf(false)).toBe(steps.length - 2);
  });

  it("does not take rows a little out of order for a fork's", () => {
    const session = new Session();
    session.tools(0.2, ["Bash"]);
    session.user(0, "Hi");
    session.assistant(1, "m1", text("Hello"));
    expect(convert(session).turns).toHaveLength(1);
  });

  it("puts a subagent under the call that started it", () => {
    const session = new Session();
    session.tools(0, ["Agent", "Bash"]);
    session.user(0, "Look around");
    session.assistant(1, "m1", call("t1", "Agent"));
    session.result(2, "t1", "Found it");
    session.assistant(9, "m2", text("Done"));

    const agent = (id: string, toolUseId: string, nestedCall?: string) => {
      const transcript = new Session("session-1", id);
      transcript.tools(1, ["Bash"]);
      transcript.user(1, "Your task", { isSidechain: true });
      if (nestedCall) {
        transcript.assistant(2, `${id}1`, call(nestedCall, "Agent"));
        transcript.result(3, nestedCall, "ok", { isSidechain: true });
      }
      transcript.assistant(5, `${id}2`, text("Found it"));
      return {
        agentId: id,
        text: jsonl(transcript.rows),
        meta: { toolUseId, agentType: "Explore" },
      };
    };
    const trajectory = trajectoryOf(
      convert(session, {
        subagents: [
          agent("a", "t1", "t2"),
          agent("b", "t2"),
          agent("c", "elsewhere"),
        ],
      }),
    );
    const [step] = agentSteps(trajectory);
    expect(step.observation?.results).toMatchObject([
      {
        content: "Found it",
        subagent_trajectory_ref: [{ trajectory_id: "a" }],
      },
    ]);
    // The agent went on after the call returned.
    expect(seconds(step.tool_calls?.[0].extra?.lmnr.end_time)).toBe(5);
    expect(trajectory.subagent_trajectories).toHaveLength(1);
    const [explore] = trajectory.subagent_trajectories!;
    expect(explore.agent.name).toBe("Explore");
    expect(explore.subagent_trajectories?.map((t) => t.trajectory_id)).toEqual([
      "b",
    ]);

    // The set they share is stored once.
    const names = trajectory.agent.tool_definitions?.map(
      (t) => t.function.name,
    );
    expect(names).toEqual(["Agent", "Bash"]);
    const defs = trajectory.extra.lmnr.defs?.tool_definitions ?? {};
    expect(Object.keys(defs)).toHaveLength(1);
    expect(agentSteps(explore)[0].extra?.lmnr?.tool_definitions).toEqual({
      $ref: Object.keys(defs)[0],
    });
  });

  it("has the system prompt first, and on calls that had another", () => {
    const session = new Session();
    session.snapshot(0, { systemPrompt: ["You are Claude", "# Memory"] });
    session.user(0, "Look around");
    session.assistant(1, "m1", call("t1", "Agent"));
    session.result(2, "t1", "Found it");
    session.assistant(3, "m2", text("Done"));
    const before = trajectoryOf(convert(session));
    expect(before.steps[0]).toEqual({
      step_id: 1,
      source: "system",
      message: "You are Claude\n\n# Memory",
    });
    expect(before.extra.lmnr.defs).toBeUndefined();

    // Resumed after an update, for longer than before it.
    session.snapshot(100, { systemPrompt: ["You are Claude 2"] });
    for (const second of [100, 200, 300]) {
      session.user(second, "And now?");
      session.assistant(second + 1, `m${second}`, text("Same"));
    }
    const agent = new Session("session-1", "a");
    agent.snapshot(1, { systemPrompt: ["You explore"] });
    agent.user(1, "Your task", { isSidechain: true });
    agent.assistant(2, "a1", text("Found it"));
    const subagent = {
      agentId: "a",
      text: jsonl(agent.rows),
      meta: { toolUseId: "t1" },
    };
    const result = convert(session, { subagents: [subagent] });
    expect(result.turns.map((turn) => turn.prompt)[0]).toBe("Look around");
    const trajectory = trajectoryOf(result);
    // The first turn, already stored, is still the same.
    expect(trajectory.steps[0]).toEqual(before.steps[0]);
    expect(trajectory.steps.map((step) => step.step_id)).toEqual(
      trajectory.steps.map((_, index) => index + 1),
    );
    const prompts = trajectory.extra.lmnr.defs?.system_prompts ?? {};
    const promptsOf = ({ steps }: typeof trajectory) =>
      steps
        .filter((step) => step.source === "agent")
        .map((step) => prompts[step.extra?.lmnr?.system_prompt?.$ref ?? ""]);
    const updated = "You are Claude 2";
    expect(promptsOf(trajectory)).toEqual([
      undefined,
      undefined,
      updated,
      updated,
      updated,
    ]);
    expect(promptsOf(trajectory.subagent_trajectories![0])).toEqual([
      "You explore",
    ]);
  });

  it("keeps a request that failed, not Claude Code's own notices", () => {
    const session = new Session();
    session.user(0, "Hi");
    const notice = { model: "<synthetic>" };
    session.assistant(1, "x1", text("No response requested."), notice);
    session.assistant(2, "x2", text("API Error: 529"), notice);
    Object.assign(lastOf(session.rows)!, {
      isApiErrorMessage: true,
      error: "overloaded",
    });
    const steps = agentSteps(trajectoryOf(convert(session, { mayGrow: true })));
    expect(steps).toHaveLength(1);
    expect(steps[0].extra?.lmnr).toMatchObject({
      status: "error",
      error: { type: "overloaded", message: "API Error: 529" },
    });
  });

  it("keeps media out and survives a half-written last line", () => {
    const session = twoTurns();
    session.user(200, [
      { type: "image", source: { type: "base64", data: "AAAA" } },
      text("What is this?"),
    ]);
    session.assistant(201, "m4", text("A cat"));
    const result = convertClaudeCodeSession(
      { text: `${jsonl(session.rows)}{"type":"user","mess` },
      { producer: PRODUCER },
    );
    expect(result.turns[2].prompt).toBe("[image]\nWhat is this?");
    expect(JSON.stringify(result.trajectory)).not.toContain("AAAA");
  });

  it("has no trajectory without a turn, and refuses other files", () => {
    const session = new Session();
    session.user(0, "Hi");
    expect(convert(session)).toMatchObject({ turns: [], trajectory: null });
    expect(() =>
      convertClaudeCodeSession({ text: "{}" }, { producer: PRODUCER }),
    ).toThrow("Not a Claude Code session");
    session.rows[0].isSidechain = true;
    expect(() => convert(session)).toThrow("subagent");
  });
});
