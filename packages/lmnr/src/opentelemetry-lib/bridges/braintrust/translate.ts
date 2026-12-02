/**
 * Pure conversions from Braintrust log rows to Laminar span attributes.
 *
 * A row is one span as Braintrust's background logger uploads it to `/logs3`
 * (merged, masked, JSON data): `span_attributes` (name, type), `input`,
 * `output`, `metadata`, `metrics`, `tags`, `scores`, `error`. Braintrust's LLM
 * integrations (`wrapOpenAI`, `wrapAnthropic`, `wrapAISDK`, ...) record the
 * request messages as `input`, the provider's response as `output`, the
 * model, provider, tools and request parameters as `metadata`, and token
 * counts as `metrics`. No Braintrust import here; `spans.ts` calls into
 * these. Port of lmnr-python's `bridges/braintrust/translate.py`; keep the
 * two in step.
 */
import { type AttributeValue } from "@opentelemetry/api";

import { toJson } from "../../../utils";
import {
  ASSOCIATION_PROPERTIES,
  GEN_AI_INPUT_MESSAGES,
  GEN_AI_OUTPUT_MESSAGES,
  GEN_AI_TOOL_DEFINITIONS,
  LaminarAttributes,
  SESSION_ID,
  SPAN_INPUT,
  SPAN_OUTPUT,
  USER_ID,
} from "../../tracing/attributes";
import {
  GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
  LS_PROVIDER_ALIASES,
  requestParameterAttributes,
} from "../shared/attributes";
import { normalizeMessages } from "../shared/messages";

type Json = Record<string, any>;
type Attrs = Record<string, AttributeValue>;

// Braintrust span types (`span_attributes.type`) recorded as LLM / TOOL
// spans; the rest (`task`, `function`, `eval`, `score`, ...) are DEFAULT.
const LLM_SPAN_TYPE = "llm";
const TOOL_SPAN_TYPE = "tool";

// Braintrust has no session or user field. These metadata keys are the
// conventional ones (the same LangSmith reads as a thread / user).
const SESSION_METADATA_KEYS = ["session_id", "thread_id", "conversation_id"];
const USER_METADATA_KEY = "user_id";

// The Braintrust attributes Laminar keeps next to the converted ones.
export const BRAINTRUST_METADATA = "braintrust.metadata";
const BRAINTRUST_METRICS = "braintrust.metrics";
export const BRAINTRUST_SCORES = "braintrust.scores";

// Metadata an LLM integration writes that becomes GenAI attributes.
const LLM_METADATA_KEYS = new Set([
  "model",
  "provider",
  "tools",
  "response_model",
  "invocation_params",
]);

// Braintrust's LangChain handler keeps the run's config metadata under
// `metadata`, next to its own keys (`braintrust`, `run_id`, ...); LangChain
// and LangGraph add theirs to it.
const LANGCHAIN_INTERNAL_PREFIXES = [
  "ls_",
  "lc_",
  "langgraph_",
  "checkpoint_",
  "__",
];
const LANGCHAIN_ROLES: Record<string, string> = {
  human: "user",
  ai: "assistant",
  system: "system",
  developer: "developer",
  tool: "tool",
  function: "tool",
  // `ChatMessage` carries its own role.
  chat: "user",
};

// `metrics` keys → Laminar usage attributes. Braintrust's `prompt_tokens`
// already counts cached and cache-creation tokens (its Anthropic integration
// adds them up), and `completion_tokens` reasoning ones, like Laminar's.
const TOKEN_METRICS: [string, string][] = [
  ["prompt_tokens", LaminarAttributes.INPUT_TOKEN_COUNT],
  ["completion_tokens", LaminarAttributes.OUTPUT_TOKEN_COUNT],
  ["tokens", LaminarAttributes.TOTAL_TOKEN_COUNT],
  // The LangChain handler's copy of `tokens`.
  ["total_tokens", LaminarAttributes.TOTAL_TOKEN_COUNT],
  ["prompt_cached_tokens", GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS],
  ["prompt_cache_creation_tokens", GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS],
  ["completion_reasoning_tokens", GEN_AI_USAGE_REASONING_OUTPUT_TOKENS],
];
// Timing metrics become the span's own start / end.
const TIME_METRICS = new Set(["start", "end"]);
const COST_METRIC = "estimated_cost";

const asObject = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const json = (value: unknown): string => toJson(value) ?? "null";

export const isLlm = (braintrustType: unknown): boolean =>
  braintrustType === LLM_SPAN_TYPE;

/** Whether Braintrust's LangChain handler recorded the span. */
const isLangchain = (metadata: Json): boolean => {
  const name = asObject(metadata.braintrust)?.integration_name;
  return typeof name === "string" && name.startsWith("langchain");
};

export const spanType = (braintrustType: unknown): string => {
  if (braintrustType === LLM_SPAN_TYPE) return "LLM";
  if (braintrustType === TOOL_SPAN_TYPE) return "TOOL";
  return "DEFAULT";
};

// --- messages ---------------------------------------------------------------

/** An OpenAI chat choice (`{index, message, finish_reason}`), not a message. */
const isChoice = (item: unknown): boolean => {
  const entry = asObject(item);
  return entry !== undefined && !("role" in entry) && !!asObject(entry.message);
};

/**
 * A LangChain message as Braintrust's LangChain handler logs it
 * (`{type: "human" | "ai" | "tool", content, tool_calls, ...}`) as a
 * `{role, content, ...}` object; other objects as they are.
 */
const langchainMessage = (message: Json): Json => {
  const kind = message.type;
  if (
    "role" in message ||
    typeof kind !== "string" ||
    !Object.getOwnPropertyDescriptor(LANGCHAIN_ROLES, kind)
  ) {
    return message;
  }
  const role =
    kind === "chat" && typeof message.role === "string"
      ? message.role
      : LANGCHAIN_ROLES[kind];
  const out: Json = { role, content: message.content };
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    out.tool_calls = message.tool_calls;
  }
  if (message.tool_call_id != null) out.tool_call_id = message.tool_call_id;
  return out;
};

const messagesOf = (items: unknown[]): unknown[] =>
  items.map((m) => {
    const message = asObject(m);
    return message ? langchainMessage(message) : m;
  });

/**
 * An LLM span's input as a message list, before `normalizeMessages`.
 *
 * Braintrust's integrations log the request messages themselves: OpenAI chat
 * messages, Responses API input (a string or items; the JS wrapper keeps
 * `instructions` in metadata, see `inputAttributes`), Anthropic messages
 * (with `system` as a system message). The LangChain handler logs LangChain
 * messages, one list per prompt of the batch (the first is used).
 * Hand-written LLM spans may log a string or `{messages}` / `{prompt}`.
 * Returns undefined for anything else; the caller keeps the raw input.
 */
export const llmInput = (value: unknown): unknown[] | undefined => {
  if (typeof value === "string") {
    return value ? [{ role: "user", content: value }] : undefined;
  }
  if (Array.isArray(value)) {
    let listed: unknown[] = value;
    if (listed.length > 0 && listed.every((m) => Array.isArray(m))) {
      listed = listed[0] as unknown[];
    }
    if (listed.length > 0 && listed.every((m) => typeof m === "string")) {
      // LangChain completion models: one prompt string per batch item.
      return [{ role: "user", content: listed[0] }];
    }
    return listed.length > 0 && listed.every((m) => asObject(m))
      ? messagesOf(listed)
      : undefined;
  }
  const data = asObject(value);
  if (!data) return undefined;
  if (Array.isArray(data.messages)) return messagesOf(data.messages);
  if (typeof data.prompt === "string" && data.prompt) {
    return [{ role: "user", content: data.prompt }];
  }
  return undefined;
};

/**
 * An LLM span's output as a message list, before `normalizeMessages`.
 *
 * Shapes: a list of OpenAI chat choices (`wrapOpenAI`, also its reduced
 * stream), Responses API output items, an Anthropic message
 * (`{role, content: [blocks]}`), LangChain `{generations}`, a message list, a
 * `{choices}` completion or a string.
 */
export const llmOutput = (value: unknown): unknown[] | undefined => {
  if (typeof value === "string") {
    return value ? [{ role: "assistant", content: value }] : undefined;
  }
  const data = asObject(value);
  if (data && "generations" in data) {
    // The LangChain handler: `{generations: [[{message | text}]]}`.
    const generations = Array.isArray(data.generations) ? data.generations : [];
    const first: unknown = generations.length > 0 ? generations[0] : [];
    const batch = Array.isArray(first) ? first : [first];
    const messages: unknown[] = [];
    for (const generation of batch) {
      const gen = asObject(generation) ?? {};
      const message = asObject(gen.message);
      if (message) {
        messages.push({ ...langchainMessage(message), role: "assistant" });
      } else if (typeof gen.text === "string") {
        messages.push({ role: "assistant", content: gen.text });
      }
    }
    return messages.length > 0 ? messages : undefined;
  }
  let listed: unknown[] | undefined = Array.isArray(value) ? value : undefined;
  if (!listed && data && Array.isArray(data.choices)) listed = data.choices;
  if (listed) {
    if (listed.length === 0) return undefined;
    if (listed.every(isChoice)) {
      return listed.map((item) => (item as Json).message);
    }
    return listed.every((item) => asObject(item))
      ? messagesOf(listed)
      : undefined;
  }
  if (!data) return undefined;
  if ("role" in data || "tool_calls" in data) return [data];
  const content = data.content;
  if (typeof content === "string" || Array.isArray(content)) {
    return [{ role: "assistant", content }];
  }
  return undefined;
};

const isSystem = (message: unknown): boolean =>
  asObject(message)?.role === "system";

/**
 * System messages before the conversation. Braintrust's Anthropic
 * integrations may append the request's `system` after the messages
 * (Python's do); Anthropic has no system messages inside a conversation, so
 * moving them is safe.
 */
const systemFirst = (messages: unknown[]): unknown[] => {
  const system = messages.filter(isSystem);
  if (system.length === 0) return messages;
  return [...system, ...messages.filter((m) => !isSystem(m))];
};

/**
 * `gen_ai.input.messages` for an LLM span with a recognized input,
 * `lmnr.span.input` otherwise. `metadata.instructions` is a Responses call's
 * system prompt, which the JS wrapper keeps out of `input`.
 */
export const inputAttributes = (
  braintrustType: unknown,
  value: unknown,
  metadata: Json,
): Attrs => {
  if (value === undefined || value === null) return {};
  if (isLlm(braintrustType)) {
    let messages = llmInput(value);
    if (messages && metadata.provider === "anthropic") {
      messages = systemFirst(messages);
    }
    const instructions = metadata.instructions;
    if (
      messages &&
      typeof instructions === "string" &&
      instructions &&
      !isSystem(messages[0])
    ) {
      messages = [{ role: "system", content: instructions }, ...messages];
    }
    if (messages) {
      return {
        [GEN_AI_INPUT_MESSAGES]: json(normalizeMessages(messages, false)),
      };
    }
  }
  return { [SPAN_INPUT]: json(value) };
};

/**
 * `gen_ai.output.messages` for an LLM span with a recognized output,
 * `lmnr.span.output` otherwise.
 */
export const outputAttributes = (
  braintrustType: unknown,
  value: unknown,
): Attrs => {
  if (value === undefined || value === null) return {};
  if (isLlm(braintrustType)) {
    const messages = llmOutput(value);
    if (messages) {
      return {
        [GEN_AI_OUTPUT_MESSAGES]: json(normalizeMessages(messages, true)),
      };
    }
  }
  return { [SPAN_OUTPUT]: json(value) };
};

// --- model, provider, usage -------------------------------------------------

/**
 * Model, provider, tool definitions and request parameters of an LLM span,
 * from the metadata Braintrust's integrations write; and the metadata left
 * over.
 */
export const llmAttributes = (
  metadata: Json,
  output: unknown,
): { attributes: Attrs; rest: Json } => {
  const out: Attrs = {};
  const params = asObject(metadata.invocation_params);
  let model: unknown = metadata.model;
  let responseModel: unknown = metadata.response_model;
  const requested = params?.model || params?.model_name;
  if (typeof requested === "string" && requested) {
    // The LangChain handler: `model` is the one that answered.
    [model, responseModel] = [requested, model];
  }
  if (typeof model === "string" && model) {
    out[LaminarAttributes.REQUEST_MODEL] = model;
  }
  if (typeof responseModel !== "string") {
    // Python's Anthropic message (the output) names the model that answered.
    responseModel = asObject(output)?.model;
  }
  if (typeof responseModel === "string" && responseModel) {
    out[LaminarAttributes.RESPONSE_MODEL] = responseModel;
  }
  const provider = metadata.provider;
  if (typeof provider === "string" && provider) {
    out[LaminarAttributes.PROVIDER] = LS_PROVIDER_ALIASES[provider] ?? provider;
  }
  const tools = metadata.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    out[GEN_AI_TOOL_DEFINITIONS] = json(tools);
  }
  // The request parameters: the wrappers log them as metadata, the
  // LangChain handler as `invocation_params`.
  if (params) Object.assign(out, requestParameterAttributes(params).attributes);
  const { attributes, rest } = requestParameterAttributes(
    Object.fromEntries(
      Object.entries(metadata).filter(([k]) => !LLM_METADATA_KEYS.has(k)),
    ),
  );
  for (const [key, value] of Object.entries(attributes)) {
    if (!(key in out)) out[key] = value;
  }
  return { attributes: out, rest: rest ?? {} };
};

/**
 * Token counts and cost from `metrics`; other metrics (time to first token,
 * ...) are kept as `braintrust.metrics`.
 */
export const metricsAttributes = (metrics: Json): Attrs => {
  const out: Attrs = {};
  const tokenKeys = new Set(TOKEN_METRICS.map(([key]) => key));
  for (const [key, attr] of TOKEN_METRICS) {
    const value = asNumber(metrics[key]);
    if (value !== undefined) out[attr] = Math.trunc(value);
  }
  const input = out[LaminarAttributes.INPUT_TOKEN_COUNT];
  const output = out[LaminarAttributes.OUTPUT_TOKEN_COUNT];
  if (
    !(LaminarAttributes.TOTAL_TOKEN_COUNT in out) &&
    (input !== undefined || output !== undefined)
  ) {
    out[LaminarAttributes.TOTAL_TOKEN_COUNT] =
      ((input as number | undefined) ?? 0) +
      ((output as number | undefined) ?? 0);
  }
  const cost = asNumber(metrics[COST_METRIC]);
  if (cost !== undefined) out[LaminarAttributes.TOTAL_COST] = cost;
  const rest: Json = {};
  for (const [key, value] of Object.entries(metrics)) {
    if (!tokenKeys.has(key) && !TIME_METRICS.has(key) && key !== COST_METRIC) {
      rest[key] = value;
    }
  }
  if (Object.keys(rest).length > 0) out[BRAINTRUST_METRICS] = json(rest);
  return out;
};

// --- session, user, tags, metadata ------------------------------------------

const text = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" && value ? value : undefined;
};

/**
 * Session, user, tags and, when `traceMetadata`, Laminar trace metadata; and
 * the metadata left over.
 *
 * Braintrust has no session or user field; the conventional metadata keys
 * (`session_id` / `thread_id` / `conversation_id`, `user_id`) become
 * Laminar's on any span. Tags (Braintrust only allows them on root spans)
 * become Laminar tags. A root span's metadata is what Braintrust filters
 * traces by, so it becomes Laminar trace metadata.
 */
export const associationAttributes = (
  metadata: Json,
  tags: unknown,
  traceMetadata: boolean,
): { attributes: Attrs; rest: Json } => {
  const out: Attrs = {};
  let source = metadata;
  let rest: Json = { ...metadata };
  if (isLangchain(metadata)) {
    // The user's metadata is the run's config metadata, without what
    // LangChain and LangGraph add.
    rest = Object.fromEntries(
      Object.entries(asObject(metadata.metadata) ?? {}).filter(
        ([k]) => !LANGCHAIN_INTERNAL_PREFIXES.some((p) => k.startsWith(p)),
      ),
    );
    source = rest;
  }
  for (const key of SESSION_METADATA_KEYS) {
    const sessionId = text(source[key]);
    if (sessionId) {
      out[SESSION_ID] = sessionId;
      break;
    }
  }
  const userId = text(source[USER_METADATA_KEY]);
  if (userId) out[USER_ID] = userId;
  for (const key of [...SESSION_METADATA_KEYS, USER_METADATA_KEY]) {
    delete rest[key];
  }

  if (Array.isArray(tags)) {
    const kept = [
      ...new Set(tags.filter((t): t is string => typeof t === "string" && !!t)),
    ];
    if (kept.length > 0) out[`${ASSOCIATION_PROPERTIES}.tags`] = kept;
  }

  if (traceMetadata) {
    for (const [key, value] of Object.entries(rest)) {
      if (value === undefined || value === null) continue;
      out[`${ASSOCIATION_PROPERTIES}.metadata.${key}`] =
        typeof value === "string" ||
        typeof value === "boolean" ||
        typeof value === "number"
          ? value
          : json(value);
    }
    rest = {};
  }
  return { attributes: out, rest };
};

// --- tools -------------------------------------------------------------------

/**
 * A tool span's identity, as Laminar's own instrumentations record it, so
 * consumers that key TOOL spans by these (lmnr-atif) find them.
 */
export const toolAttributes = (
  braintrustType: unknown,
  name: string,
  metadata: Json,
): Attrs => {
  if (braintrustType !== TOOL_SPAN_TYPE) return {};
  const out: Attrs = {
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": name,
    "gen_ai.tool.type": "function",
  };
  const toolCallId = metadata.tool_call_id;
  if (typeof toolCallId === "string" && toolCallId) {
    out["gen_ai.tool.call.id"] = toolCallId;
  }
  return out;
};

// --- errors ------------------------------------------------------------------

const EXCEPTION_LINE = /^([A-Za-z_][\w.]*)(?::\s?([\s\S]*))?$/;

/**
 * An `exception` event's attributes from a row's `error`.
 *
 * Python's `@traced` records the formatted traceback, whose last line is
 * `Type: message`. JS records `message\n\nstack`, where the stack starts
 * with `Type: message`, so the type comes from that line when the first one
 * is the bare message. Anything else is the message.
 */
export const exceptionAttributes = (error: unknown): Attrs => {
  if (typeof error !== "string") {
    return { "exception.type": "Error", "exception.message": json(error) };
  }
  const trimmed = error.trim();
  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0) {
    return { "exception.type": "Error", "exception.message": "" };
  }
  const head = lines[0].startsWith("Traceback (most recent call last)")
    ? lines[lines.length - 1].trim()
    : lines[0].trim();
  let type = "Error";
  let message = head;
  const match = EXCEPTION_LINE.exec(head);
  if (match && match[2] !== undefined) {
    type = match[1];
    message = match[2].trim();
  } else {
    // JS: `bad input` followed by the stack's `TypeError: bad input`.
    for (const line of lines.slice(1)) {
      const stackHead = EXCEPTION_LINE.exec(line.trim());
      if (stackHead && stackHead[2]?.trim() === head) {
        type = stackHead[1];
        break;
      }
    }
  }
  const out: Attrs = {
    "exception.type": type,
    "exception.message": message,
  };
  if (lines.length > 1) out["exception.stacktrace"] = trimmed;
  return out;
};

export const errorStatusMessage = (error: unknown): string => {
  const attributes = exceptionAttributes(error);
  return `${String(attributes["exception.type"])}: ${String(attributes["exception.message"])}`;
};
