import { describe, expect, it } from "vitest";

import { convertCodexSession } from "../src";
import { readCodexRolloutInfo } from "../src/codex/convert";
import { lastOf } from "../src/json";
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

class Rollout {
  readonly rows: Row[] = [];

  constructor(
    readonly id: string,
    meta: Row = {},
    second = 0,
  ) {
    this.add(second, "session_meta", {
      id,
      cwd: "/work/app",
      cli_version: "0.180.0",
      model_provider: "openai",
      ...meta,
    });
  }

  add(second: number, type: string, payload: Row): void {
    const ordinal = this.rows.length;
    this.rows.push({ timestamp: at(second), ordinal, type, payload });
  }

  item(second: number, payload: Row): void {
    this.add(second, "response_item", payload);
  }

  event(second: number, type: string, payload: Row = {}): void {
    this.add(second, "event_msg", { type, ...payload });
  }

  user(second: number, text: string, kind = "user.text"): void {
    this.item(second, {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: [kind],
      },
    });
  }

  answer(second: number, text: string): void {
    const content = [{ type: "output_text", text }];
    this.item(second, { type: "message", role: "assistant", content });
  }

  call(second: number, id: string, name: string, args: string, row: Row = {}) {
    this.item(second, {
      type: "function_call",
      call_id: id,
      name,
      arguments: args,
      ...row,
    });
  }

  output(second: number, id: string, output: unknown): void {
    this.item(second, { type: "function_call_output", call_id: id, output });
  }

  usage(second: number, id: string): void {
    this.add(second, "token_usage_record", {
      response_id: id,
      model: "gpt-6",
      usage: {
        input_tokens: 100,
        cached_input_tokens: 80,
        cache_write_input_tokens: 15,
        output_tokens: 9,
        reasoning_output_tokens: 4,
      },
    });
  }

  start(second: number, turnId: string): void {
    this.event(second, "task_started", { turn_id: turnId });
    this.add(second, "turn_context", {
      turn_id: turnId,
      model: "gpt-6",
      effort: "low",
    });
  }

  get text(): string {
    return jsonl(this.rows);
  }
}

const convert = (
  rollout: Rollout,
  { related = [], mayGrow }: { related?: Rollout[]; mayGrow?: boolean } = {},
) =>
  convertCodexSession(
    { text: rollout.text, related: related.map(({ text }) => ({ text })) },
    { producer: PRODUCER, mayGrow },
  );

const twoTurns = (): Rollout => {
  const rollout = new Rollout("thread-1");
  rollout.start(1, "turn-1");
  rollout.item(1, {
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text: "You are Codex" }],
  });
  rollout.user(1, "<environment_context>", "environments.environment_context");
  rollout.user(2, "List the files");
  rollout.item(3, { type: "reasoning", summary: [{ text: "Easy" }] });
  rollout.answer(3, "Listing");
  rollout.call(4, "c1", "shell", '{"cmd":"ls"}');
  rollout.usage(5, "resp-1");
  rollout.output(7, "c1", "Exit code: 2\nWall time: 0 seconds\nOutput:\nno");
  rollout.answer(9, "Failed");
  rollout.usage(9, "resp-2");
  rollout.event(9, "task_complete", { turn_id: "turn-1" });
  rollout.start(100, "turn-2");
  rollout.user(100, "Never mind");
  rollout.answer(102, "Ok");
  rollout.usage(102, "resp-3");
  rollout.event(102, "task_complete", { turn_id: "turn-2" });
  return rollout;
};

describe("convertCodexSession", () => {
  it("marks Codex's own turns and leaves its instructions out", () => {
    const result = convert(twoTurns());
    const trajectory = trajectoryOf(result);
    expect(trajectory).toMatchObject({
      session_id: "thread-1",
      trajectory_id: "thread-1",
      agent: { name: "codex", version: "0.180.0", model_name: "openai/gpt-6" },
    });
    expect(turnIds(trajectory)).toEqual(["turn-1", "turn-2"]);
    expect(result.turns.map((turn) => turn.prompt)).toEqual([
      "List the files",
      "Never mind",
    ]);
    expect(JSON.stringify(trajectory)).not.toMatch(/You are|environment_/);
  });

  it("joins the items of a response into one model call", () => {
    const [first, second] = agentSteps(trajectoryOf(convert(twoTurns())));
    expect(first).toMatchObject({
      message: "Listing",
      reasoning_content: "Easy",
      reasoning_effort: "low",
      tool_calls: [{ function_name: "shell", arguments: { cmd: "ls" } }],
      metrics: {
        prompt_tokens: 100,
        completion_tokens: 9,
        cached_tokens: 80,
        extra: { lmnr: { cache_creation_tokens: 15, reasoning_tokens: 4 } },
      },
      extra: { lmnr: { response_id: "resp-1" } },
    });
    expect(first.observation?.results[0].extra?.lmnr.status).toBe("error");
    const times = [first, second].map((step) => [
      seconds(step.extra?.lmnr?.start_time),
      seconds(step.extra?.lmnr?.end_time),
    ]);
    expect(times).toEqual([
      [2, 5],
      [7, 9],
    ]);
  });

  it("leaves out a last turn the agent may still be on", () => {
    const rollout = twoTurns();
    rollout.start(200, "turn-3");
    rollout.user(200, "Go on");
    rollout.answer(201, "On it");
    rollout.usage(201, "resp-4");
    const result = convert(rollout, { mayGrow: true });
    expect(result.unfinishedTurn).toBe(true);
    expect(turnIds(trajectoryOf(result))).toEqual(["turn-1", "turn-2"]);
    expect(convert(rollout).turns).toHaveLength(3);
    rollout.event(202, "turn_aborted", { turn_id: "turn-3" });
    // One that has no answer yet says nothing about the one before it.
    const next = twoTurns();
    next.start(200, "turn-3");
    next.user(200, "Go on");
    const started = convert(next, { mayGrow: true });
    expect(started.unfinishedTurn).toBe(false);
    expect(started.turns).toHaveLength(2);
    expect(convert(rollout, { mayGrow: true }).turns).toHaveLength(3);
  });

  it("has the call of a compaction in its turn, and the input after it", () => {
    const rollout = twoTurns();
    rollout.start(200, "turn-3");
    // Codex compacts before it reads the prompt.
    rollout.usage(205, "resp-4");
    rollout.add(205, "compacted", {
      message: "",
      replacement_history: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "List the files" }],
        },
        { type: "compaction", encrypted_content: "gAAAA" },
      ],
    });
    rollout.user(206, "Go on");
    rollout.answer(208, "Done");
    rollout.usage(208, "resp-5");
    const result = convert(rollout);
    const { steps } = trajectoryOf(result);
    const start = steps.findIndex(
      (step) => step.extra?.lmnr?.turn_id === "turn-3",
    );
    expect(steps[start]).toMatchObject({ source: "system", message: "" });
    expect(steps[start + 1]).toMatchObject({
      source: "agent",
      metrics: { prompt_tokens: 100 },
      extra: { lmnr: { response_id: "resp-4" } },
    });
    expect(lastOf(steps)?.extra?.lmnr?.input_messages).toEqual([
      { role: "user", content: "List the files" },
      {
        role: "user",
        content: "[encrypted summary of the conversation so far]",
      },
      { role: "user", content: "Go on" },
    ]);
    expect(result.turns[2].prompt).toBe("Go on");
    expect(JSON.stringify(steps)).not.toContain("gAAAA");
  });

  it("forgets the turns the user rolled back", () => {
    const rollout = twoTurns();
    rollout.event(150, "thread_rolled_back", { num_turns: 1 });
    rollout.start(200, "turn-3");
    rollout.user(200, "Try again");
    rollout.answer(201, "Ok");
    const last = lastOf(agentSteps(trajectoryOf(convert(rollout))));
    const roles = last?.extra?.lmnr?.input_messages?.map((m) => m.content);
    expect(roles?.slice(-2)).toEqual(["Failed", "Try again"]);
  });

  it("puts a subagent under the call that started it", () => {
    const parent = new Rollout("thread-1");
    parent.start(1, "turn-1");
    parent.user(1, "Look around");
    const namespace = "collaboration";
    parent.call(2, "c1", "spawn_agent", "{}", { namespace });
    parent.usage(2, "resp-1");
    parent.output(3, "c1", '{"task_name":"/root/read"}');
    parent.answer(9, "Done");
    parent.event(9, "task_complete", { turn_id: "turn-1" });

    const child = new Rollout(
      "thread-2",
      {
        parent_thread_id: "thread-1",
        agent_path: "/root/read",
        subagent_history_start_ordinal: 2,
      },
      3,
    );
    child.user(3, "Look around");
    child.start(3, "turn-x");
    child.item(3, {
      type: "agent_message",
      content: [{ type: "input_text", text: "Read it" }],
    });
    child.answer(5, "It says hi");
    const unrelated = new Rollout("thread-3", { parent_thread_id: "other" });

    const trajectory = trajectoryOf(
      convert(parent, { related: [unrelated, child] }),
    );
    const [step] = agentSteps(trajectory);
    expect(step.tool_calls?.[0].function_name).toBe(
      "collaboration.spawn_agent",
    );
    expect(step.observation?.results[0].subagent_trajectory_ref).toEqual([
      { trajectory_id: "thread-2" },
    ]);
    const [read] = trajectory.subagent_trajectories!;
    expect(read.agent.name).toBe("read");
    // What it inherited is context, not its own.
    expect(read.steps.map((s) => s.is_copied_context === true)).toEqual([
      true,
      false,
      false,
    ]);
    expect(turnIds(read)).toEqual([]);
    expect(() => convert(child)).toThrow("subagent of session thread-1");
  });

  it("has the system prompt first, not other instructions", () => {
    const base_instructions = { text: "You are Codex, an agent" };
    const rollout = new Rollout("thread-1", { base_instructions });
    rollout.rows.push(...twoTurns().rows.slice(1));
    const { steps } = trajectoryOf(convert(rollout));
    expect(steps[0]).toEqual({
      step_id: 1,
      source: "system",
      message: "You are Codex, an agent",
    });
    expect(steps.slice(1).some((step) => step.source === "system")).toBe(false);
  });

  it("reads a fork's history from the rollout it names", () => {
    const fork = new Rollout(
      "thread-9",
      {
        forked_from_id: "thread-1",
        history_base: { thread_id: "thread-1", end_ordinal_exclusive: 13 },
      },
      300,
    );
    fork.start(301, "turn-9");
    fork.user(301, "Another way");
    fork.answer(302, "Ok");
    const result = convert(fork, { related: [twoTurns()] });
    expect(result.turns.map((turn) => turn.id)).toEqual(["turn-9"]);
    const { steps } = trajectoryOf(result);
    const copied = steps.filter((step) => step.is_copied_context);
    expect(copied.map((step) => step.message)).toEqual([
      "List the files",
      "Listing",
      "Failed",
    ]);
  });

  it("reads files of versions without turn ids or usage records", () => {
    const rollout = new Rollout("thread-1");
    const user = (second: number, text: string) =>
      rollout.item(second, {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      });
    user(1, "<environment_context>...</environment_context>");
    user(2, "List the files");
    rollout.item(3, {
      type: "local_shell_call",
      call_id: "c1",
      action: { type: "exec", command: ["ls"] },
    });
    rollout.output(4, "c1", '{"output":"a.txt","metadata":{"exit_code":1}}');
    const usage = { input_tokens: 50, output_tokens: 5 };
    rollout.event(4, "token_count", { info: { last_token_usage: usage } });
    // The model has the result but hasn't answered.
    expect(convert(rollout, { mayGrow: true }).unfinishedTurn).toBe(true);
    rollout.answer(5, "One file");
    user(9, "Thanks");
    rollout.answer(10, "Sure");
    const result = convert(rollout, { mayGrow: true });
    const trajectory = trajectoryOf(result);
    expect(turnIds(trajectory)).toEqual(["message-2", "message-7"]);
    const [step] = agentSteps(trajectory);
    expect(step).toMatchObject({
      tool_calls: [{ function_name: "local_shell" }],
      metrics: { prompt_tokens: 50 },
      observation: {
        results: [{ content: "a.txt", extra: { lmnr: { status: "error" } } }],
      },
    });
  });
});

describe("readCodexRolloutInfo", () => {
  it("says which other rollouts a file belongs with", () => {
    const [line] = new Rollout("thread-2", {
      source: { subagent: { thread_spawn: { parent_thread_id: "thread-1" } } },
      history_base: { thread_id: "rollout-0", end_ordinal_exclusive: 3 },
    }).text.split("\n");
    expect(readCodexRolloutInfo(line)).toEqual({
      threadId: "thread-2",
      parentThreadId: "thread-1",
      baseRolloutId: "rollout-0",
    });
    expect(readCodexRolloutInfo('{"type":"other"}')).toBeUndefined();
  });
});
