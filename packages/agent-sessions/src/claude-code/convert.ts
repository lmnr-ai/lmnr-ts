import {
  contentOf,
  type Position,
  SPEC_VERSION,
  TrajectoryBuilder,
} from "../builder";
import { Defs } from "../defs";
import {
  isObject,
  type Json,
  lastOf,
  num,
  parseRows,
  str,
  timeOf,
} from "../json";
import type {
  Content,
  ConvertedSession,
  ConvertOptions,
  Step,
  ToolDefinition,
  Trajectory,
} from "../types";

/** `<session>/subagents/agent-<id>.jsonl` and the `.meta.json` beside it. */
export interface ClaudeCodeSubagent {
  agentId: string;
  text: string;
  /** Parsed `.meta.json`: `toolUseId` is the call that started the agent. */
  meta: unknown;
}

export interface ClaudeCodeSession {
  /** `~/.claude/projects/<project>/<session>.jsonl` */
  text: string;
  /** Every subagent of the session, nested ones included. */
  subagents?: ClaudeCodeSubagent[];
}

interface Subagent {
  agentId: string;
  text: string;
  toolUseId: string;
  type?: string;
  description?: string;
}

const INTERRUPTED = "[Request interrupted by user";
const ORDER_MS = 1000;
/** Claude Code writes its own notices as messages of this model. */
const SYNTHETIC_MODEL = "<synthetic>";

const roleOf = (row: Json): "user" | "assistant" | undefined =>
  // Other rows can carry a message too, e.g. copies of a request's content.
  row.type === "user" || row.type === "assistant" ? row.type : undefined;

export const isClaudeCodeSession = (rows: Json[]): boolean =>
  rows.some(
    (row) =>
      roleOf(row) &&
      isObject(row.message) &&
      str(row.uuid) &&
      str(row.sessionId),
  );

const blocksOf = (content: unknown): Json[] => {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  return Array.isArray(content) ? content.filter(isObject) : [];
};

/** A block the model read, as text. Media only leaves a mention. */
const blockText = (block: Json): string => {
  if (block.type === "text") {
    return str(block.text) ?? "";
  }
  if (block.type === "image" || block.type === "document") {
    return `[${block.type}]`;
  }
  return JSON.stringify(block);
};

const contentOfBlocks = (content: unknown): Content =>
  contentOf(blocksOf(content).map(blockText).filter(Boolean));

const xmlTag = (text: string, tag: string): string | undefined =>
  text.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1].trim();

/**
 * A background task that ended reaches the model as `<task-notification>` XML:
 * as a user message, or in a `queued_command` when the model is busy.
 */
const isNotification = (row: Json, text: string): boolean =>
  row.origin?.kind === "task-notification" ||
  text.trimStart().startsWith("<task-notification>");

/** A tool in either shape Claude Code records it in. */
const toolDefinition = (tool: unknown): ToolDefinition | undefined => {
  if (!isObject(tool) || !str(tool.name)) {
    return undefined;
  }
  const parameters = tool.input_schema ?? tool.schema;
  return {
    type: "function",
    function: {
      name: tool.name,
      ...(str(tool.description) && { description: tool.description }),
      ...(isObject(parameters) && { parameters }),
    },
  };
};

const toolDefinitions = (tools: unknown): ToolDefinition[] =>
  Array.isArray(tools)
    ? tools.map(toolDefinition).filter((tool) => tool !== undefined)
    : [];

/**
 * How many of the first rows are another session's: a fork starts with a copy
 * of the one it was made from, with the times and ids that one gave them.
 */
const copiedRows = (rows: Json[]): number => {
  const times = rows.map((row) => timeOf(row.timestamp));
  const createdMs = times.find((ms) => ms !== undefined) ?? 0;
  const isFork = times.some(
    // Rows written together can be a little out of order.
    (ms) => ms !== undefined && ms < createdMs - ORDER_MS,
  );
  let count = 0;
  rows.forEach((row, index) => {
    const ms = times[index];
    const isOlder = isFork && ms !== undefined && ms < createdMs;
    if (isObject(row.forkedFrom) || isOlder) {
      count = index + 1;
    }
  });
  return count;
};

/** Reads the rows of one transcript, the session's or a subagent's. */
class Transcript {
  readonly builder: TrajectoryBuilder;
  version: string | undefined;
  model: string | undefined;

  private readonly positions = new Map<string, Position>();
  private readonly stepOfRow = new Map<string, Step>();
  private message: { id: string; step: Step } | undefined;
  private tools: { inline: ToolDefinition[]; deferred: ToolDefinition[] } = {
    inline: [],
    deferred: [],
  };
  /** A compaction whose summary is the next row. */
  private boundary: Json | undefined;
  /** Background work the model will hear from: task id by tool call id. */
  private readonly pending = new Map<string, string | undefined>();
  private wasInterrupted = false;

  constructor(
    defs: Defs,
    private readonly isSession: boolean,
  ) {
    this.builder = new TrajectoryBuilder(defs);
  }

  read(rows: Json[]): void {
    const copied = this.isSession ? copiedRows(rows) : 0;
    for (const [index, row] of rows.entries()) {
      if (this.isSession && row.isSidechain === true) {
        // Before subagents had files of their own.
        continue;
      }
      this.version = str(row.version) ?? this.version;
      const ms = timeOf(row.timestamp);
      this.builder.isCopied = index < copied;
      this.readRow(row, ms);
      if (str(row.uuid)) {
        this.positions.set(row.uuid, this.builder.position());
      }
    }
    this.builder.isCopied = false;
  }

  /** Whether the last turn got its answer. */
  isFinished(): boolean {
    if (this.wasInterrupted) {
      return true;
    }
    const last = lastOf(
      this.builder.steps.filter((step) => step.source !== "system"),
    );
    const reason = last?.extra?.lmnr?.finish_reason;
    return (
      last?.source === "agent" &&
      (last.extra?.lmnr?.status === "error" ||
        (reason !== undefined &&
          reason !== "tool_use" &&
          reason !== "pause_turn")) &&
      !this.builder.hasOpenToolCall(last) &&
      this.pending.size === 0
    );
  }

  private readRow(row: Json, ms: number | undefined): void {
    if (row.type === "attachment" && isObject(row.attachment)) {
      this.readAttachment(row.attachment, ms);
    } else if (row.type === "system" && row.subtype === "compact_boundary") {
      this.boundary = row;
    } else if (roleOf(row) === "user" && isObject(row.message)) {
      this.readUser(row, row.message.content, ms);
    } else if (roleOf(row) === "assistant" && isObject(row.message)) {
      this.readAssistant(row, row.message, ms);
    }
  }

  private readAttachment(attachment: Json, ms: number | undefined): void {
    if (attachment.type === "prompt_snapshot") {
      if (Array.isArray(attachment.systemPrompt)) {
        // Joined the way it is in the request.
        const parts = attachment.systemPrompt.filter(str);
        this.builder.useSystemPrompt(parts.join("\n\n"));
      }
      if (Array.isArray(attachment.tools)) {
        this.tools.inline = toolDefinitions(attachment.tools);
        this.offerTools();
      }
    } else if (attachment.type === "deferred_tools_record") {
      const byName = new Map(
        this.tools.deferred.map((tool) => [tool.function.name, tool]),
      );
      for (const tool of toolDefinitions(attachment.entries)) {
        byName.set(tool.function.name, tool);
      }
      this.tools.deferred = [...byName.values()];
      this.offerTools();
    } else if (attachment.type === "queued_command") {
      // Sent while the model was working; it reads it with the next results.
      const content = contentOfBlocks(attachment.prompt);
      const text = blocksOf(attachment.prompt).map(blockText).join("\n");
      if (text) {
        this.resolveTask(text);
        this.builder.user(content, ms);
      }
    }
  }

  private offerTools(): void {
    const tools = [...this.tools.inline, ...this.tools.deferred];
    if (this.tools.inline.length > 0) {
      this.builder.offerTools(tools);
    }
  }

  private readUser(row: Json, content: unknown, ms: number | undefined): void {
    const blocks = blocksOf(content);
    const text = blocks
      .filter((block) => block.type !== "tool_result")
      .map(blockText)
      .join("\n");
    if (row.isCompactSummary === true) {
      this.compact(text, ms);
      return;
    }
    for (const block of blocks) {
      if (block.type === "tool_result") {
        this.readResult(row, block, ms);
      }
    }
    if (!text) {
      return;
    }
    const isInterruption = text.startsWith(INTERRUPTED);
    const isPrompt =
      !row.isMeta &&
      !isInterruption &&
      !isNotification(row, text) &&
      !blocks.some((block) => block.type === "tool_result");
    if (isPrompt && this.isSession) {
      // A prompt that doesn't follow the last row was sent after a rewind.
      const parent = this.positions.get(row.parentUuid);
      if (parent) {
        this.builder.rewind(parent);
      }
      this.pending.clear();
      if (str(row.uuid)) {
        this.builder.startTurn(row.uuid);
      }
    } else {
      this.resolveTask(text);
    }
    this.wasInterrupted = isInterruption;
    this.message = undefined;
    this.builder.user(
      contentOfBlocks(blocks.filter((block) => block.type !== "tool_result")),
      ms,
    );
  }

  private readResult(row: Json, block: Json, ms: number | undefined): void {
    const callId = str(block.tool_use_id);
    const content = contentOfBlocks(block.content);
    const isKnown =
      callId !== undefined &&
      this.builder.toolResult(callId, content, ms, block.is_error === true);
    if (!isKnown) {
      // What starts a forked subagent: the call is in its parent.
      this.builder.user(content, ms);
      return;
    }
    const details = isObject(row.toolUseResult) ? row.toolUseResult : {};
    if (details.isAsync === true || details.status === "async_launched") {
      this.pending.set(callId, str(details.agentId));
    } else if (str(details.backgroundTaskId)) {
      this.pending.set(callId, details.backgroundTaskId);
    }
  }

  /** A notification says that a background task ended. */
  private resolveTask(text: string): void {
    if (!text.includes("<task-notification>")) {
      return;
    }
    const callId = xmlTag(text, "tool-use-id");
    const taskId = xmlTag(text, "task-id");
    for (const [pendingCall, pendingTask] of this.pending) {
      if (pendingCall === callId || (taskId && pendingTask === taskId)) {
        this.pending.delete(pendingCall);
      }
    }
  }

  private compact(summary: string, ms: number | undefined): void {
    const metadata = this.boundary?.compactMetadata;
    const uuids: unknown[] = Array.isArray(metadata?.preservedMessages?.uuids)
      ? metadata.preservedMessages.uuids
      : [];
    const kept = uuids
      .map((uuid) => this.stepOfRow.get(uuid as string))
      .filter((step) => step !== undefined);
    this.boundary = undefined;
    this.message = undefined;
    this.builder.compact(summary, ms, { kept: [...new Set(kept)] });
  }

  private readAssistant(
    row: Json,
    message: Json,
    ms: number | undefined,
  ): void {
    if (message.model === SYNTHETIC_MODEL) {
      this.readNotice(row, message, ms);
      return;
    }
    // One message is a row per block, with results already in between.
    const id = str(message.id) ?? str(row.uuid) ?? "";
    if (this.message?.id !== id) {
      this.model = str(message.model)
        ? `anthropic/${message.model}`
        : this.model;
      const step = this.builder.call(this.model, str(row.effort));
      this.message = { id, step };
    }
    const { step } = this.message;
    this.wasInterrupted = false;
    if (str(row.uuid)) {
      this.stepOfRow.set(row.uuid, step);
    }
    this.builder.callEnds(step, ms);
    const lmnr = step.extra!.lmnr!;
    lmnr.response_id = str(message.id);
    // Known once the message is whole, so the last row has it.
    lmnr.finish_reason = str(message.stop_reason) ?? lmnr.finish_reason;
    for (const block of blocksOf(message.content)) {
      this.readOutput(step, block, ms);
    }
    if (isObject(message.usage)) {
      const usage = message.usage;
      const cacheRead = num(usage.cache_read_input_tokens);
      const cacheWrite = num(usage.cache_creation_input_tokens);
      this.builder.setUsage(step, {
        input: num(usage.input_tokens) + cacheRead + cacheWrite,
        output: num(usage.output_tokens),
        cacheRead,
        cacheWrite,
        reasoning: num(usage.output_tokens_details?.thinking_tokens),
      });
    }
  }

  private readOutput(step: Step, block: Json, ms: number | undefined): void {
    if (block.type === "text") {
      this.builder.addText(step, str(block.text) ?? "");
    } else if (block.type === "thinking") {
      this.builder.addReasoning(step, str(block.thinking) ?? "");
    } else if (str(block.name) && str(block.type)?.endsWith("tool_use")) {
      const call = { id: str(block.id), name: block.name, input: block.input };
      this.builder.addToolCall(step, call, ms);
    } else if (str(block.tool_use_id)) {
      // A tool that ran on the API's side, such as its web search.
      const content = contentOfBlocks(block.content);
      this.builder.toolResult(block.tool_use_id, content, ms, false);
    }
  }

  /** Not from a model. Only a failed request is worth keeping. */
  private readNotice(row: Json, message: Json, ms: number | undefined): void {
    if (row.isApiErrorMessage !== true) {
      return;
    }
    const text = blocksOf(message.content).map(blockText).join("\n");
    const step = this.builder.call(this.model, undefined);
    this.builder.callEnds(step, ms);
    Object.assign(step.extra!.lmnr!, {
      status: "error",
      error: { type: str(row.error) ?? "APIError", message: text },
    });
    this.message = undefined;
  }
}

/** The agents that `builder`'s calls started. Each is in one place only. */
const linkSubagents = (
  builder: TrajectoryBuilder,
  subagents: Subagent[],
  sessionId: string,
  defs: Defs,
): Trajectory[] => {
  const linked: Trajectory[] = [];
  const callIds = new Set(builder.ownToolCallIds());
  const others = subagents.filter((agent) => !callIds.has(agent.toolUseId));
  for (const agent of subagents) {
    if (!callIds.has(agent.toolUseId)) {
      continue;
    }
    const transcript = new Transcript(defs, false);
    transcript.read(parseRows(agent.text));
    if (transcript.builder.steps.length === 0) {
      continue;
    }
    const nested = linkSubagents(transcript.builder, others, sessionId, defs);
    transcript.builder.finish(false);
    const trajectory: Trajectory = {
      schema_version: "ATIF-v1.8",
      session_id: sessionId,
      trajectory_id: agent.agentId,
      agent: {
        name: agent.type ?? "subagent",
        version: transcript.version ?? "unknown",
        ...(transcript.model && { model_name: transcript.model }),
        ...(agent.description && {
          extra: { description: agent.description },
        }),
      },
      steps: transcript.builder.steps,
      ...(nested.length > 0 && { subagent_trajectories: nested }),
      extra: { lmnr: { spec_version: SPEC_VERSION } },
    };
    builder.linkSubagent(agent.toolUseId, trajectory);
    linked.push(trajectory);
  }
  return linked;
};

/** A Claude Code session as one trajectory that marks its turns. */
export const convertClaudeCodeSession = (
  { text, subagents = [] }: ClaudeCodeSession,
  { producer, mayGrow = false }: ConvertOptions,
): ConvertedSession => {
  const rows = parseRows(text);
  const first = rows.find((row) => roleOf(row) && str(row.sessionId));
  if (!first) {
    throw new Error("Not a Claude Code session: it has no messages");
  }
  if (first.isSidechain === true) {
    throw new Error("This is a subagent's file. Push its session's file");
  }
  const sessionId: string = first.sessionId;
  const cwd = str(first.cwd);
  const branch = str(
    lastOf(rows.filter((row) => str(row.gitBranch)))?.gitBranch,
  );

  const defs = new Defs();
  const transcript = new Transcript(defs, true);
  const { builder } = transcript;
  transcript.read(rows);
  // The user going on means that the turn before is over.
  const wentOn = builder.dropUnansweredTurn();
  const unfinishedTurn =
    mayGrow &&
    !wentOn &&
    builder.sessionTurns().length > 0 &&
    !transcript.isFinished();
  if (unfinishedTurn) {
    builder.dropLastTurn();
  }
  const turns = builder.sessionTurns();
  const base = { sessionId, cwd, turns, unfinishedTurn };
  if (turns.length === 0) {
    return { ...base, trajectory: null };
  }

  const linked = linkSubagents(
    builder,
    subagents.flatMap(({ agentId, text, meta }) =>
      isObject(meta) && str(meta.toolUseId)
        ? {
            agentId,
            text,
            toolUseId: meta.toolUseId,
            type: str(meta.agentType),
            description: str(meta.description),
          }
        : [],
    ),
    sessionId,
    defs,
  );
  const tools = builder.finish(true);
  const trajectory: Trajectory = {
    schema_version: "ATIF-v1.8",
    session_id: sessionId,
    trajectory_id: sessionId,
    agent: {
      name: "claude-code",
      version: transcript.version ?? "unknown",
      ...(transcript.model && { model_name: transcript.model }),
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
