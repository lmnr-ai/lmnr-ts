import {
  contentOf,
  type Position,
  SPEC_VERSION,
  TrajectoryBuilder,
  textOf,
} from "../builder";
import { Defs } from "../defs";
import {
  isObject,
  type Json,
  lastOf,
  num,
  parseJson,
  parseRows,
  str,
  timeOf,
} from "../json";
import type {
  Content,
  ConvertedSession,
  ConvertOptions,
  LmnrMessage,
  Step,
  ToolDefinition,
  Trajectory,
} from "../types";

/** `~/.codex/sessions/<date>/rollout-<time>-<rollout id>.jsonl` */
export interface CodexRollout {
  text: string;
  /**
   * The id in the file's name. Another rollout can refer to it, and it is not
   * always the thread's: a thread that was reverted has a file per revert.
   */
  rolloutId?: string;
}

export interface CodexSession extends CodexRollout {
  /**
   * Rollouts this one may refer to: its subagents, and what it was forked from.
   * Unrelated ones are ignored.
   */
  related?: CodexRollout[];
}

/** What a rollout's first line says about it, to find related ones. */
export interface CodexRolloutInfo {
  threadId: string;
  /** Set when the thread is a subagent. */
  parentThreadId?: string;
  /** The rollout whose history this one goes on from without repeating it. */
  baseRolloutId?: string;
}

interface Rollout {
  id: string;
  meta: Json;
  rows: Json[];
}

/** Copied rows are written at once, right after the file's first line. */
const COPY_MS = 1000;

/** What Codex tells the model itself, as messages of the user. */
const CONTEXT_TAGS = [
  "environment_context",
  "user_instructions",
  "permissions instructions",
  "skills_instructions",
  "apps_instructions",
  "plugins_instructions",
  "recommended_plugins",
  "collaboration_mode",
  "multi_agent_role",
  "multi_agent_mode",
];
const isContext = (text: string): boolean =>
  text.startsWith("# AGENTS.md instructions") ||
  CONTEXT_TAGS.some((tag) => text.trimStart().startsWith(`<${tag}>`));

/** Messages in the user's place that nobody typed, but the model answers to. */
const INJECTED =
  /^\s*<(turn_aborted|skill|subagent_notification|user_shell_command|hook_prompt)\b/;

const partText = (part: unknown): string => {
  if (typeof part === "string") {
    return part;
  }
  if (!isObject(part)) {
    return "";
  }
  if (typeof part.text === "string") {
    return part.text;
  }
  if (part.type === "input_image" || part.type === "input_audio") {
    return `[${part.type.slice("input_".length)}]`;
  }
  // Only OpenAI can read it.
  return part.encrypted_content ? "[encrypted]" : JSON.stringify(part);
};

const partsOf = (content: unknown): string[] =>
  (Array.isArray(content) ? content : [content]).map(partText).filter(Boolean);

const metadataOf = (item: Json): Json => {
  const metadata = item.internal_chat_message_metadata_passthrough;
  return isObject(metadata) ? metadata : {};
};

/** A `user` message, without the context Codex adds. */
const readUserMessage = (item: Json): { texts: string[]; isTyped: boolean } => {
  const { content_item_kinds: kinds } = metadataOf(item);
  const parts = Array.isArray(item.content) ? item.content : [item.content];
  if (Array.isArray(kinds) && kinds.some((k) => str(k)?.startsWith("user."))) {
    const typed = parts.filter((_, i) => str(kinds[i])?.startsWith("user."));
    return { texts: partsOf(typed), isTyped: true };
  }
  const texts = partsOf(parts).filter((text) => !isContext(text));
  // Files of older versions don't say which messages the user typed.
  const isTyped = !Array.isArray(kinds) && !INJECTED.test(texts[0] ?? "");
  return { texts, isTyped };
};

const agentMessage = (item: Json): string[] =>
  partsOf(item.content).filter((text) => text.trim());

const reasoningText = (item: Json): string => {
  const content = partsOf(item.content ?? []);
  return (content.length > 0 ? content : partsOf(item.summary ?? [])).join(
    "\n\n",
  );
};

interface Call {
  id?: string;
  name: string;
  input: unknown;
  /** Of a tool that ran on OpenAI's side: Codex records no output for it. */
  result?: string;
}

const callOf = (item: Json): Call | undefined => {
  const id = str(item.call_id) ?? str(item.id);
  const namespace = str(item.namespace);
  const name = qualified(namespace, str(item.name) ?? "tool");
  switch (item.type) {
    case "function_call":
      return { id, name, input: item.arguments };
    case "custom_tool_call":
      return { id, name, input: item.input };
    case "local_shell_call":
      return { id, name: "local_shell", input: item.action };
    case "tool_search_call":
      return { id, name: "tool_search", input: item.arguments };
    case "web_search_call":
      return { id, name: "web_search", input: item.action ?? {}, result: "" };
    case "image_generation_call": {
      const input = { prompt: item.revised_prompt };
      return { id, name: "image_generation", input, result: "[image]" };
    }
    default:
      return undefined;
  }
};

const qualified = (namespace: string | undefined, name: string): string =>
  namespace && namespace !== "functions" ? `${namespace}.${name}` : name;

const OUTPUTS = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
]);

const readOutput = (item: Json): { content: Content; isError: boolean } => {
  if (item.type === "tool_search_output") {
    return { content: JSON.stringify(item.tools ?? []), isError: false };
  }
  const { output } = item;
  if (typeof output !== "string") {
    const content = contentOf(partsOf(output));
    return { content, isError: failed(textOf(content)) };
  }
  // Older versions wrap a command's output.
  const parsed = output.startsWith("{") ? parseJson(output) : undefined;
  if (isObject(parsed) && typeof parsed.output === "string") {
    const isError = num(parsed.metadata?.exit_code) > 0;
    return { content: parsed.output, isError };
  }
  return { content: output, isError: failed(output) };
};

/** The exit code is in the lines Codex puts before a command's output. */
const failed = (output: string): boolean =>
  /^(Exit code:|Process exited with code) [1-9]/m.test(
    output.split(/^(?:Output|Total output lines):/m, 1)[0].slice(0, 500),
  );

const toolDefinitions = (
  tools: unknown,
  namespace?: string,
): ToolDefinition[] =>
  (Array.isArray(tools) ? tools : []).flatMap((tool) => {
    if (!isObject(tool) || !str(tool.name)) {
      return [];
    }
    if (tool.type === "namespace") {
      return toolDefinitions(tool.tools, tool.name);
    }
    // A custom tool takes text instead of arguments.
    const parameters =
      tool.type === "custom"
        ? { type: "object", properties: { input: { type: "string" } } }
        : tool.parameters;
    return {
      type: "function",
      function: {
        name: qualified(namespace, tool.name),
        ...(str(tool.description) && { description: tool.description }),
        ...(isObject(parameters) && { parameters }),
      },
    };
  });

/** The history a compaction left, as messages. */
const replacementMessages = (items: unknown[]): LmnrMessage[] => {
  const messages: LmnrMessage[] = [];
  for (const item of items.filter(isObject)) {
    const call = callOf(item);
    if (call) {
      // Reuses the builder's shapes for the call.
      const builder = new TrajectoryBuilder(new Defs());
      const step = builder.call(undefined, undefined);
      builder.addToolCall(step, call, undefined);
      messages.push({
        role: "assistant",
        content: "",
        tool_calls: step.tool_calls,
      });
    } else if (OUTPUTS.has(item.type)) {
      messages.push({
        role: "tool",
        content: readOutput(item).content,
        tool_call_id: str(item.call_id),
      });
    } else if (item.type === "message" && item.role === "assistant") {
      const content = contentOf(partsOf(item.content));
      messages.push({ role: "assistant", content });
    } else if (item.type === "message" && item.role === "user") {
      const { texts } = readUserMessage(item);
      if (texts.length > 0) {
        messages.push({ role: "user", content: contentOf(texts) });
      }
    } else if (item.type === "agent_message") {
      messages.push({ role: "user", content: contentOf(agentMessage(item)) });
    } else if (COMPACTIONS.has(item.type)) {
      messages.push({ role: "user", content: ENCRYPTED_SUMMARY });
    }
  }
  return messages;
};

const COMPACTIONS = new Set(["compaction", "compaction_summary"]);
const ENCRYPTED_SUMMARY = "[encrypted summary of the conversation so far]";

/** Reads the rows of one thread, the session's or a subagent's. */
class Thread {
  readonly builder: TrajectoryBuilder;
  model: string | undefined;
  /** Threads this one started: thread id by tool call id. */
  readonly spawned = new Map<string, string>();
  /** The same for a call that only answered with the agent's path. */
  readonly spawnedPaths = new Map<string, string>();

  private readonly provider: string;
  private effort: string | undefined;
  /** The model call being read. */
  private step: Step | undefined;
  /** The last one, whose usage can still follow. */
  private lastStep: Step | undefined;
  /** Usage of a call without output: a compaction. */
  private unusedUsage: Json | undefined;
  private hasUsageRecords = false;
  private hasTurnIds = false;
  private tools = new Map<string, ToolDefinition>();
  private userMessages: Position[] = [];
  /** Whether the last turn ended. Unknown in old files. */
  private isTurnOver: boolean | undefined;

  constructor(
    private readonly rollout: Rollout,
    defs: Defs,
    private readonly isSession: boolean,
  ) {
    this.builder = new TrajectoryBuilder(defs);
    this.builder.useSystemPrompt(str(rollout.meta.base_instructions?.text));
    this.provider = str(rollout.meta.model_provider) ?? "openai";
  }

  /** `base` is history of other rollouts that this one doesn't repeat. */
  read(base: Json[]): void {
    const { rows, meta } = this.rollout;
    const all = [...base, ...rows];
    this.hasUsageRecords = all.some((r) => r.type === "token_usage_record");
    this.hasTurnIds = all.some((r) => isObject(r.payload) && turnIdOf(r));
    const ownStart = base.length + copiedRows(meta, rows);
    all.forEach((row, index) => {
      this.builder.isCopied = index < ownStart;
      if (index === ownStart) {
        this.closeCall();
      }
      if (isObject(row.payload)) {
        this.readRow(row, row.payload, index, timeOf(row.timestamp));
      }
    });
  }

  isFinished(): boolean {
    if (this.isTurnOver !== undefined) {
      return this.isTurnOver;
    }
    const last = lastOf(
      this.builder.steps.filter((step) => step.source !== "system"),
    );
    // After a tool's result the model still has to answer.
    return last?.source === "agent" && !last.tool_calls;
  }

  private closeCall(): void {
    this.step = undefined;
  }

  private readRow(
    row: Json,
    payload: Json,
    index: number,
    ms: number | undefined,
  ): void {
    switch (row.type) {
      case "turn_context":
        this.startTurn(str(payload.turn_id), ms);
        this.model = str(payload.model)
          ? `${this.provider}/${payload.model}`
          : this.model;
        this.effort = str(payload.effort) ?? this.effort;
        break;
      case "response_item":
        this.readItem(payload, index, ms);
        break;
      case "token_usage_record":
        this.readUsageRecord(payload, ms);
        break;
      case "compacted":
        this.compact(payload, ms);
        break;
      case "event_msg":
        this.readEvent(payload, ms);
        break;
    }
  }

  private startTurn(id: string | undefined, ms: number | undefined): void {
    if (id && this.isSession) {
      this.builder.startTurn(id);
    }
    this.builder.arrived(ms);
  }

  private readEvent(event: Json, ms: number | undefined): void {
    switch (event.type) {
      case "task_started":
      case "turn_started":
        this.closeCall();
        this.startTurn(str(event.turn_id), ms);
        this.isTurnOver = false;
        break;
      case "task_complete":
      case "turn_complete":
      case "turn_aborted":
        this.closeCall();
        this.isTurnOver = true;
        break;
      case "thread_rolled_back": {
        const count = num(event.num_turns);
        const [position] = count ? this.userMessages.splice(-count) : [];
        if (position) {
          this.closeCall();
          this.builder.rewind(position);
        }
        break;
      }
      case "token_count":
        if (!this.hasUsageRecords && this.lastStep) {
          const usage = event.info?.last_token_usage;
          if (isObject(usage) && !this.lastStep.metrics) {
            this.setUsage(this.lastStep, usage);
          }
        }
        break;
      case "collab_agent_spawn_end":
        this.spawn(event.call_id, event.new_thread_id);
        break;
      case "item_completed":
        if (event.item?.type === "SubAgentActivity") {
          this.spawn(event.item.id, event.item.agent_thread_id);
        }
        break;
    }
  }

  private spawn(callId: unknown, threadId: unknown): void {
    // Later activity of the agent has ids of its own, which match no call.
    if (str(callId) && str(threadId) && !this.builder.isCopied) {
      this.spawned.set(callId as string, threadId as string);
    }
  }

  private readItem(item: Json, index: number, ms: number | undefined): void {
    if (item.type === "additional_tools") {
      this.offerTools(item.tools);
    } else if (OUTPUTS.has(item.type)) {
      this.readToolOutput(item, ms);
    } else if (item.type === "agent_message") {
      this.readInput(agentMessage(item), ms);
    } else if (item.type === "message" && item.role !== "assistant") {
      // The rest is instructions to the model.
      if (item.role === "user") {
        this.readUser(item, index, ms);
      }
    } else {
      this.readModelOutput(item, ms);
    }
  }

  private readInput(texts: string[], ms: number | undefined): void {
    if (texts.length > 0) {
      this.closeCall();
      this.builder.user(contentOf(texts), ms);
    }
  }

  private readUser(item: Json, index: number, ms: number | undefined): void {
    const { texts, isTyped } = readUserMessage(item);
    if (texts.length > 0 && isTyped) {
      this.userMessages.push(this.builder.position());
      if (!this.hasTurnIds) {
        // The file only grows, so a message keeps its place.
        this.startTurn(`message-${index}`, ms);
      }
    }
    this.readInput(texts, ms);
  }

  private readToolOutput(item: Json, ms: number | undefined): void {
    this.closeCall();
    const callId = str(item.call_id);
    const { content, isError } = readOutput(item);
    if (!callId || !this.builder.toolResult(callId, content, ms, isError)) {
      this.builder.user(content, ms);
      return;
    }
    const output = parseJson(textOf(content));
    if (isObject(output) && !this.builder.isCopied) {
      if (str(output.agent_id) && !this.spawned.has(callId)) {
        this.spawned.set(callId, output.agent_id);
      } else if (str(output.task_name)) {
        this.spawnedPaths.set(callId, output.task_name);
      }
    }
  }

  private readModelOutput(item: Json, ms: number | undefined): void {
    const call = callOf(item);
    const isOutput =
      call || item.type === "message" || item.type === "reasoning";
    if (!isOutput) {
      return;
    }
    this.step ??= this.builder.call(this.model, this.effort);
    const { step } = this;
    this.lastStep = step;
    this.builder.callEnds(step, ms);
    if (call) {
      const id = this.builder.addToolCall(step, call, ms);
      if (call.result !== undefined) {
        this.builder.toolResult(id, call.result, ms, false);
      }
    } else if (item.type === "reasoning") {
      this.builder.addReasoning(step, reasoningText(item));
    } else {
      this.builder.addText(step, partsOf(item.content).join("\n"));
    }
  }

  /** Follows the output of a call, and ends it. */
  private readUsageRecord(record: Json, ms: number | undefined): void {
    if (!isObject(record.usage)) {
      return;
    }
    if (!this.step) {
      this.unusedUsage = record;
      return;
    }
    this.recordUsage(this.step, record, record.usage, ms);
    this.closeCall();
  }

  private recordUsage(
    step: Step,
    record: Json,
    usage: Json,
    ms: number | undefined,
  ): void {
    this.setUsage(step, usage);
    this.builder.callEnds(step, ms);
    if (str(record.model)) {
      step.model_name = `${this.provider}/${record.model}`;
    }
    if (str(record.response_id)) {
      step.extra!.lmnr!.response_id = record.response_id;
    }
  }

  private setUsage(step: Step, usage: Json): void {
    this.builder.setUsage(step, {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheRead: num(usage.cached_input_tokens),
      cacheWrite: num(usage.cache_write_input_tokens),
      reasoning: num(usage.reasoning_output_tokens),
    });
  }

  private compact(compacted: Json, ms: number | undefined): void {
    this.closeCall();
    if (this.unusedUsage) {
      // The call that wrote the summary. Its output is encrypted.
      const step = this.builder.call(this.model, this.effort);
      const { usage } = this.unusedUsage;
      this.recordUsage(step, this.unusedUsage, usage, ms);
      this.unusedUsage = undefined;
    }
    const history = compacted.replacement_history;
    const items: Json[] = Array.isArray(history)
      ? history.filter(isObject)
      : [];
    const tools = items.filter((item) => item.type === "additional_tools");
    if (tools.length > 0) {
      this.tools.clear();
      this.offerTools(tools.flatMap((item) => item.tools ?? []));
    }
    this.userMessages = [];
    this.builder.compact(str(compacted.message) ?? ENCRYPTED_SUMMARY, ms, {
      ...(items.length > 0 && { replacement: replacementMessages(items) }),
    });
  }

  private offerTools(tools: unknown): void {
    for (const tool of toolDefinitions(tools)) {
      this.tools.set(tool.function.name, tool);
    }
    if (this.tools.size > 0) {
      this.builder.offerTools([...this.tools.values()]);
    }
  }
}

const turnIdOf = ({ type, payload }: Json): string | undefined =>
  type === "turn_context" ||
  payload.type === "task_started" ||
  payload.type === "turn_started"
    ? str(payload.turn_id)
    : undefined;

/** How many of the first rows are another thread's, copied into this file. */
const copiedRows = (meta: Json, rows: Json[]): number => {
  const start = meta.subagent_history_start_ordinal;
  if (typeof start === "number") {
    const own = rows.findIndex((row) => num(row.ordinal) >= start);
    return own < 0 ? rows.length : own;
  }
  const isCopy =
    str(meta.forked_from_id) &&
    rows.some((row, i) => i > 0 && row.type === "session_meta");
  const createdMs = timeOf(rows[0]?.timestamp);
  if (!isCopy || createdMs === undefined) {
    return 0;
  }
  const own = rows.findIndex(
    (row) => (timeOf(row.timestamp) ?? 0) > createdMs + COPY_MS,
  );
  return own < 0 ? rows.length : own;
};

export const isCodexSession = ([first]: Json[]): boolean =>
  first?.type === "session_meta" && isObject(first.payload);

/** What the first line says, or `undefined` when it is no rollout. */
export const readCodexRolloutInfo = (
  firstLine: string,
): CodexRolloutInfo | undefined => {
  const row = parseJson(firstLine);
  if (!isObject(row) || row.type !== "session_meta" || !isObject(row.payload)) {
    return undefined;
  }
  const meta = row.payload;
  const threadId = str(meta.id);
  return threadId
    ? {
        threadId,
        parentThreadId: parentThreadOf(meta),
        baseRolloutId: str(meta.history_base?.thread_id),
      }
    : undefined;
};

const parentThreadOf = (meta: Json): string | undefined =>
  str(meta.parent_thread_id) ??
  str(meta.source?.subagent?.thread_spawn?.parent_thread_id);

const agentPathOf = (meta: Json): string | undefined =>
  str(meta.agent_path) ?? str(meta.source?.subagent?.thread_spawn?.agent_path);

const openRollout = ({ text, rolloutId }: CodexRollout): Rollout | null => {
  const rows = parseRows(text);
  const meta = rows.find((row) => row.type === "session_meta")?.payload;
  return isObject(meta) && str(meta.id)
    ? { id: rolloutId ?? meta.id, meta, rows }
    : null;
};

/** The rows a rollout goes on from, when it only names where they are. */
const baseRows = (
  rollout: Rollout,
  rollouts: Rollout[],
  seen: Set<string> = new Set(),
): Json[] => {
  const base = rollout.meta.history_base;
  if (!isObject(base) || seen.has(rollout.id)) {
    return [];
  }
  seen.add(rollout.id);
  const from = rollouts.find((other) => other.id === base.thread_id);
  if (!from) {
    return [];
  }
  const end = num(base.end_ordinal_exclusive);
  return [
    ...baseRows(from, rollouts, seen),
    ...from.rows.filter((row) => num(row.ordinal) < end),
  ];
};

/** The threads that `thread`'s calls started. Each is in one place only. */
const linkSubagents = (
  thread: Thread,
  threadId: string,
  sessionId: string,
  rollouts: Rollout[],
  defs: Defs,
  linked: Set<string>,
): Trajectory[] => {
  const trajectories: Trajectory[] = [];
  const { builder } = thread;
  for (const callId of builder.ownToolCallIds()) {
    const id = thread.spawned.get(callId);
    const path = thread.spawnedPaths.get(callId);
    const matches = rollouts.filter(({ meta }) =>
      id
        ? meta.id === id
        : path !== undefined &&
          parentThreadOf(meta) === threadId &&
          agentPathOf(meta) === path,
    );
    // A thread that was reverted has a file per revert.
    const child = lastOf(matches);
    if (!child || linked.has(child.meta.id)) {
      continue;
    }
    linked.add(child.meta.id);
    const sub = new Thread(child, defs, false);
    sub.read(baseRows(child, rollouts));
    if (sub.builder.steps.length === 0) {
      continue;
    }
    const nested = linkSubagents(
      sub,
      child.meta.id,
      sessionId,
      rollouts,
      defs,
      linked,
    );
    sub.builder.finish(false);
    const { meta } = child;
    const agentPath = agentPathOf(meta);
    const trajectory: Trajectory = {
      schema_version: "ATIF-v1.8",
      session_id: sessionId,
      trajectory_id: meta.id,
      agent: {
        name:
          str(meta.agent_role) ??
          lastOf(agentPath?.split("/") ?? []) ??
          str(meta.agent_nickname) ??
          "subagent",
        version: str(meta.cli_version) ?? "unknown",
        ...(sub.model && { model_name: sub.model }),
        ...(agentPath && { extra: { agent_path: agentPath } }),
      },
      steps: sub.builder.steps,
      ...(nested.length > 0 && { subagent_trajectories: nested }),
      extra: { lmnr: { spec_version: SPEC_VERSION } },
    };
    builder.linkSubagent(callId, trajectory);
    trajectories.push(trajectory);
  }
  return trajectories;
};

/** A Codex session as one trajectory that marks its turns. */
export const convertCodexSession = (
  { related = [], ...file }: CodexSession,
  { producer, mayGrow = false }: ConvertOptions,
): ConvertedSession => {
  const rollout = openRollout(file);
  if (!rollout) {
    throw new Error("Not a Codex session: it has no session_meta line");
  }
  const { meta } = rollout;
  const parent = parentThreadOf(meta);
  if (parent) {
    throw new Error(`This is a subagent of session ${parent}. Push that one`);
  }
  const rollouts = related.map(openRollout).filter((other) => other !== null);
  const sessionId: string = meta.id;
  const cwd = str(meta.cwd);
  const branch = str(meta.git?.branch);

  const defs = new Defs();
  const thread = new Thread(rollout, defs, true);
  const { builder } = thread;
  thread.read(baseRows(rollout, rollouts));
  // A turn that started means that the one before is over.
  const wentOn = builder.dropUnansweredTurn();
  const unfinishedTurn =
    mayGrow &&
    !wentOn &&
    builder.sessionTurns().length > 0 &&
    !thread.isFinished();
  if (unfinishedTurn) {
    builder.dropLastTurn();
  }
  const turns = builder.sessionTurns();
  const base = { sessionId, cwd, turns, unfinishedTurn };
  if (turns.length === 0) {
    return { ...base, trajectory: null };
  }

  const linked = linkSubagents(
    thread,
    sessionId,
    sessionId,
    rollouts,
    defs,
    new Set([sessionId]),
  );
  const tools = builder.finish(true);
  const trajectory: Trajectory = {
    schema_version: "ATIF-v1.8",
    session_id: sessionId,
    trajectory_id: sessionId,
    agent: {
      name: "codex",
      version: str(meta.cli_version) ?? "unknown",
      ...(thread.model && { model_name: thread.model }),
      ...(tools && { tool_definitions: tools }),
    },
    steps: builder.steps,
    ...(linked.length > 0 && { subagent_trajectories: linked }),
    extra: {
      ...(cwd && { cwd }),
      ...(branch && { git_branch: branch }),
      lmnr: {
        spec_version: SPEC_VERSION,
        producer,
        ...builder.usedDefs(linked),
      },
    },
  };
  return { ...base, trajectory };
};
