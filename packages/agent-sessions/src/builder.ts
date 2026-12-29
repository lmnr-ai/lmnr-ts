import type { Defs } from "./defs";
import { isObject, lastOf, parseJson } from "./json";
import type {
  Content,
  LmnrMessage,
  ObservationResult,
  SessionTurn,
  Step,
  ToolCall,
  ToolDefinition,
  Trajectory,
} from "./types";

/** The version of `spec/lmnr-atif` the files follow. */
export const SPEC_VERSION = "0.1.2";

const MAX_ERROR_CHARS = 2000;

/** What the model reads next: steps, or messages no step holds. */
type Entry = { step: Step } | { message: LmnrMessage };

/** A point in the conversation to go back to. */
export interface Position {
  entries: Entry[];
  length: number;
}

export interface Usage {
  /** All input tokens, cached or not. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

interface Turn {
  id: string;
  /** Index of its first step. */
  start: number;
  isMarked: boolean;
}

/** What a call was configured with, by the keys in `Defs`. */
interface Config {
  tools?: string;
  prompt?: string;
}

const time = (ms: number): string =>
  new Date(ms).toISOString().replace("Z", "000Z");

export const textOf = (content: Content | undefined): string =>
  typeof content === "string"
    ? content
    : (content ?? []).map((part) => part.text).join("\n");

/** One text is a string; several stay apart. */
export const contentOf = (texts: string[]): Content =>
  texts.length > 1
    ? texts.map((text) => ({ type: "text", text }))
    : (texts[0] ?? "");

/** The messages a step adds to the conversation (lmnr-atif §6.4). */
const messagesOf = (step: Step): LmnrMessage[] => {
  const results = step.observation?.results ?? [];
  if (step.source !== "agent") {
    const role = step.source;
    return [
      ...(step.message.length > 0 ? [{ role, content: step.message }] : []),
      ...results.map(
        (result): LmnrMessage => ({
          role: "user",
          content: result.content ?? "",
        }),
      ),
    ];
  }
  return [
    {
      role: "assistant",
      content: step.message,
      ...(step.reasoning_content && {
        reasoning_content: step.reasoning_content,
      }),
      ...(step.tool_calls && {
        tool_calls: step.tool_calls.map(({ extra, ...call }) => ({
          ...call,
          ...(extra?.lmnr.raw_arguments !== undefined && {
            extra: { lmnr: { raw_arguments: extra.lmnr.raw_arguments } },
          }),
        })),
      }),
    },
    ...results.map(
      (result): LmnrMessage => ({
        role: "tool",
        content: result.content ?? "",
        tool_call_id: result.source_call_id,
      }),
    ),
  ];
};

/**
 * Writes one agent's conversation, a session's or a subagent's, as ATIF steps.
 * It follows what the model reads, so a call whose input is not just the steps
 * before it (after a compaction or a rewind) gets that input written out.
 */
export class TrajectoryBuilder {
  readonly steps: Step[] = [];
  /** Set by the caller while it adds history of another conversation. */
  isCopied = false;

  private context: Entry[] = [];
  private isRebased = false;
  private turns: Turn[] = [];
  private readonly calls = new Map<string, { step: Step; call: ToolCall }>();
  private config: Config = {};
  private readonly configOf = new Map<Step, Config>();
  /** When the last thing the next call reads arrived. */
  private inputMs: number | undefined;
  private callEndMs: number | undefined;

  constructor(private readonly defs: Defs) {}

  // --- Turns ---

  /** The steps from here on are a new turn, once one of them calls the model. */
  startTurn(id: string): void {
    if (this.isCopied || this.turns.some((turn) => turn.id === id)) {
      return;
    }
    const last = lastOf(this.turns);
    if (last && !last.isMarked) {
      // It never got to the model: its steps are part of the turn before it.
      this.turns.pop();
    }
    this.turns.push({ id, start: this.steps.length, isMarked: false });
  }

  private markTurn(): void {
    const turn = lastOf(this.turns);
    if (!turn || turn.isMarked || this.isCopied) {
      return;
    }
    turn.isMarked = true;
    let first = this.steps
      .slice(turn.start)
      .find((step) => step.source !== "agent");
    if (!first) {
      // Only these steps can start a turn. An empty one adds no message.
      first = this.push({
        source: "system",
        message: "",
        ...(this.inputMs !== undefined && { timestamp: time(this.inputMs) }),
        extra: { context_management: { type: "turn_start" } },
      });
    }
    first.extra = {
      ...first.extra,
      lmnr: { ...first.extra?.lmnr, turn_id: turn.id },
    };
  }

  /**
   * Leaves out what follows the last turn that called the model. Returns
   * whether something did.
   */
  dropUnansweredTurn(): boolean {
    const last = lastOf(this.turns);
    if (!last || last.isMarked) {
      return false;
    }
    this.dropLastTurn();
    return true;
  }

  dropLastTurn(): void {
    const last = this.turns.pop();
    if (last) {
      this.steps.length = last.start;
    }
  }

  sessionTurns(): SessionTurn[] {
    return this.turns.map((turn, index) => {
      const steps = this.steps.slice(turn.start, this.turns[index + 1]?.start);
      const prompt = steps.find((step) => step.source === "user");
      return {
        id: turn.id,
        prompt: textOf(prompt?.message),
        startTime: (prompt ?? steps[0])?.timestamp,
      };
    });
  }

  // --- Steps ---

  private push(step: Omit<Step, "step_id">): Step {
    const full: Step = {
      step_id: this.steps.length + 1,
      ...step,
      ...(this.isCopied && { is_copied_context: true }),
    };
    this.steps.push(full);
    this.context.push({ step: full });
    return full;
  }

  /** Something the next call waited for arrived. */
  arrived(ms: number | undefined): void {
    if (ms !== undefined) {
      this.inputMs = Math.max(this.inputMs ?? ms, ms);
    }
  }

  user(message: Content, ms: number | undefined): void {
    this.push({
      source: "user",
      message,
      ...(ms !== undefined && { timestamp: time(ms) }),
    });
    this.arrived(ms);
  }

  /** A model call that starts now. The caller adds its output as it reads it. */
  call(model: string | undefined, effort: string | undefined): Step {
    this.markTurn();
    const inputMessages = this.isRebased
      ? this.context.flatMap((entry) =>
          "step" in entry ? messagesOf(entry.step) : [entry.message],
        )
      : undefined;
    this.isRebased = false;
    const startMs =
      this.inputMs === undefined
        ? this.callEndMs
        : Math.max(this.inputMs, this.callEndMs ?? this.inputMs);
    const step = this.push({
      source: "agent",
      message: "",
      ...(model && { model_name: model }),
      ...(effort && { reasoning_effort: effort }),
      llm_call_count: 1,
      extra: {
        lmnr: {
          ...(startMs !== undefined && { start_time: time(startMs) }),
          ...(inputMessages && { input_messages: inputMessages }),
        },
      },
    });
    this.configOf.set(step, this.config);
    return step;
  }

  /** The call was still answering at `ms`. */
  callEnds(step: Step, ms: number | undefined): void {
    if (ms === undefined) {
      return;
    }
    const lmnr = step.extra!.lmnr!;
    const end = time(ms);
    lmnr.start_time ??= end;
    // Clocks can step back; a call can't end before it starts.
    lmnr.end_time = end > lmnr.start_time ? end : lmnr.start_time;
    step.timestamp = lmnr.end_time;
    this.callEndMs = ms;
  }

  addText(step: Step, text: string): void {
    if (text) {
      step.message = step.message ? `${textOf(step.message)}\n\n${text}` : text;
    }
  }

  addReasoning(step: Step, text: string): void {
    if (text) {
      step.reasoning_content = step.reasoning_content
        ? `${step.reasoning_content}\n\n${text}`
        : text;
    }
  }

  /** `input` is the arguments, or their text as the model wrote it. */
  addToolCall(
    step: Step,
    { id, name, input }: { id?: string; name: string; input: unknown },
    ms: number | undefined,
  ): string {
    const parsed = typeof input === "string" ? parseJson(input) : input;
    const raw = typeof input === "string" ? input : JSON.stringify(input);
    const lmnr = {
      ...(ms !== undefined && { start_time: time(ms), end_time: time(ms) }),
      ...(!isObject(parsed) && raw !== undefined && { raw_arguments: raw }),
    };
    const index = step.tool_calls?.length ?? 0;
    const call: ToolCall = {
      tool_call_id: id ?? `step-${step.step_id}-call-${index + 1}`,
      function_name: name,
      arguments: isObject(parsed) ? parsed : {},
      ...(Object.keys(lmnr).length > 0 && { extra: { lmnr } }),
    };
    step.tool_calls = [...(step.tool_calls ?? []), call];
    this.calls.set(call.tool_call_id, { step, call });
    return call.tool_call_id;
  }

  /** Returns whether the conversation has the call. */
  toolResult(
    callId: string,
    content: Content,
    ms: number | undefined,
    isError: boolean,
  ): boolean {
    this.arrived(ms);
    const found = this.calls.get(callId);
    if (!found) {
      return false;
    }
    this.toolEnds(callId, ms);
    const result = this.result(callId);
    result.content ??= content;
    if (isError) {
      const message = textOf(content).slice(0, MAX_ERROR_CHARS);
      result.extra = {
        lmnr: { status: "error", error: { type: "ToolError", message } },
      };
    }
    return true;
  }

  /** The tool, or a subagent it started, ran until `ms` at least. */
  toolEnds(callId: string, ms: number | undefined): void {
    const lmnr = this.calls.get(callId)?.call.extra?.lmnr;
    if (lmnr?.end_time && ms !== undefined && time(ms) > lmnr.end_time) {
      lmnr.end_time = time(ms);
    }
  }

  private result(callId: string): ObservationResult {
    const { step } = this.calls.get(callId)!;
    step.observation ??= { results: [] };
    const { results } = step.observation;
    let result = results.find((r) => r.source_call_id === callId);
    if (!result) {
      result = { source_call_id: callId };
      results.push(result);
    }
    return result;
  }

  hasOpenToolCall(step: Step): boolean {
    const answered = new Set(
      step.observation?.results.map((result) => result.source_call_id),
    );
    return (step.tool_calls ?? []).some(
      (call) => !answered.has(call.tool_call_id),
    );
  }

  /** The calls of the steps that ran here. */
  ownToolCallIds(): string[] {
    return this.steps
      .filter((step) => !step.is_copied_context)
      .flatMap((step) => step.tool_calls ?? [])
      .map((call) => call.tool_call_id);
  }

  linkSubagent(callId: string, subagent: Trajectory): void {
    const { trajectory_id } = subagent;
    this.result(callId).subagent_trajectory_ref = [{ trajectory_id }];
    const last = lastOf(subagent.steps)?.timestamp;
    this.toolEnds(callId, last === undefined ? undefined : Date.parse(last));
  }

  setUsage(step: Step, usage: Usage): void {
    const lmnr = {
      ...(usage.reasoning > 0 && { reasoning_tokens: usage.reasoning }),
      ...(usage.cacheWrite > 0 && { cache_creation_tokens: usage.cacheWrite }),
    };
    step.metrics = {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      cached_tokens: usage.cacheRead,
      ...(Object.keys(lmnr).length > 0 && { extra: { lmnr } }),
    };
  }

  /** The calls from here on are offered these tools. */
  offerTools(tools: ToolDefinition[]): void {
    this.config = { ...this.config, tools: this.defs.tools.key(tools) };
  }

  /** The calls from here on have this system prompt. */
  useSystemPrompt(text: string | undefined): void {
    if (text) {
      this.config = { ...this.config, prompt: this.defs.prompts.key(text) };
    }
  }

  // --- Conversation ---

  position(): Position {
    return { entries: this.context, length: this.context.length };
  }

  /** The user went back: the model no longer reads what came after. */
  rewind(position: Position): void {
    if (
      position.entries === this.context &&
      position.length === this.context.length
    ) {
      return;
    }
    this.context = position.entries.slice(0, position.length);
    this.isRebased = true;
  }

  /**
   * The model reads `summary` instead of everything before it, then the steps
   * `kept`, or exactly `replacement` when the agent recorded it.
   */
  compact(
    summary: string,
    ms: number | undefined,
    { kept = [], replacement }: { kept?: Step[]; replacement?: LmnrMessage[] },
  ): void {
    const step = this.push({
      source: "system",
      message: "",
      ...(ms !== undefined && { timestamp: time(ms) }),
      observation: { results: [{ content: summary }] },
      extra: {
        context_management: { type: "compaction", boundary: "replace" },
      },
    });
    this.context = replacement
      ? replacement.map((message) => ({ message }))
      : [{ step }, ...kept.map((k) => ({ step: k }))];
    this.isRebased = true;
    this.arrived(ms);
  }

  // --- Result ---

  /**
   * Says what each call was configured with. A session's first system prompt
   * becomes its first step, and its most common tools are returned, for
   * `agent.tool_definitions`. Everything else is a `$ref`. Call it last.
   */
  finish(isRoot: boolean): ToolDefinition[] | undefined {
    const calls = this.steps.filter((step) => this.configOf.has(step));
    const tools = this.finishTools(calls, isRoot);
    this.finishPrompts(calls, isRoot);
    return tools ? this.defs.tools.get(tools) : undefined;
  }

  private finishTools(calls: Step[], isRoot: boolean): string | undefined {
    // The first calls can come before the first record of the tools.
    const recorded = calls.map((step) => this.configOf.get(step)?.tools);
    const first = recorded.find(Boolean);
    const keys = recorded.map((key) => key ?? first);
    const counts = new Map<string, number>();
    for (const key of keys) {
      if (key) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const [common] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
    calls.forEach((step, index) => {
      const key = keys[index];
      if (key && !(isRoot && key === common)) {
        step.extra!.lmnr!.tool_definitions = { $ref: key };
      }
    });
    return isRoot ? common : undefined;
  }

  private finishPrompts(calls: Step[], isRoot: boolean): void {
    const own = calls.filter((step) => !step.is_copied_context);
    const promptOf = (step: Step) => this.configOf.get(step)?.prompt;
    // Not the most common one, which can change as the session grows.
    const first = isRoot && own.length > 0 ? promptOf(own[0]) : undefined;
    for (const step of own) {
      const key = promptOf(step);
      if (key && key !== first) {
        step.extra!.lmnr!.system_prompt = { $ref: key };
      }
    }
    if (first) {
      const message = this.defs.prompts.get(first);
      this.steps.unshift({ step_id: 0, source: "system", message });
      this.steps.forEach((step, index) => {
        step.step_id = index + 1;
      });
    }
  }

  /** For the root: every value that a `$ref` in the session names. */
  usedDefs(subagents: Trajectory[]): Pick<Trajectory["extra"]["lmnr"], "defs"> {
    const tools = new Map<string, ToolDefinition[]>();
    const prompts = new Map<string, string>();
    const collect = (steps: Step[], nested: Trajectory[]): void => {
      for (const { extra } of steps) {
        const toolsRef = extra?.lmnr?.tool_definitions?.$ref;
        if (toolsRef) {
          tools.set(toolsRef, this.defs.tools.get(toolsRef));
        }
        const promptRef = extra?.lmnr?.system_prompt?.$ref;
        if (promptRef) {
          prompts.set(promptRef, this.defs.prompts.get(promptRef));
        }
      }
      for (const { steps, subagent_trajectories } of nested) {
        collect(steps, subagent_trajectories ?? []);
      }
    };
    collect(this.steps, subagents);
    const defs = {
      ...(prompts.size > 0 && { system_prompts: Object.fromEntries(prompts) }),
      ...(tools.size > 0 && { tool_definitions: Object.fromEntries(tools) }),
    };
    return Object.keys(defs).length > 0 ? { defs } : {};
  }
}
