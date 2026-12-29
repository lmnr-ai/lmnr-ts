/**
 * Pure functions that turn a finished Langfuse span's attributes into the
 * Laminar / OTel GenAI attributes added to Laminar's copy of the span. Port of
 * the langfuse path of lmnr-python's
 * `opentelemetry_lib/opentelemetry/instrumentation/langfuse/translate.py` +
 * `processor.py::_translate` (the openinference / LiteLLM path is not ported:
 * those spans never go through the `langfuse-sdk` tracer in JS).
 */
import { type Attributes, type AttributeValue } from "@opentelemetry/api";

import { parseJson, toJson } from "../../../utils";
import {
  ASSOCIATION_PROPERTIES,
  GEN_AI_INPUT_MESSAGES,
  GEN_AI_OUTPUT_MESSAGES,
  GEN_AI_TOOL_DEFINITIONS,
  LaminarAttributes,
  SESSION_ID,
  SPAN_BRIDGE_NAME,
  SPAN_BRIDGE_VERSION,
  SPAN_INPUT,
  SPAN_OUTPUT,
  SPAN_TYPE,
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

// Langfuse attribute names (`LangfuseOtelSpanAttributes` in @langfuse/core),
// duplicated so the SDK has no runtime dependency on Langfuse.
export const LANGFUSE_TRACER_NAME = "langfuse-sdk";
const TRACE_INPUT = "langfuse.trace.input";
const TRACE_OUTPUT = "langfuse.trace.output";
const TRACE_TAGS = "langfuse.trace.tags";
const TRACE_METADATA = "langfuse.trace.metadata";
const TRACE_USER_ID = "user.id";
const TRACE_SESSION_ID = "session.id";
// Older names Langfuse's server still reads (before `user.id` / `session.id`).
const TRACE_COMPAT_USER_ID = "langfuse.user.id";
const TRACE_COMPAT_SESSION_ID = "langfuse.session.id";
// Set on a span Langfuse must treat as the trace root despite its parent.
const AS_ROOT = "langfuse.internal.as_root";
const OBSERVATION_TYPE = "langfuse.observation.type";
const OBSERVATION_INPUT = "langfuse.observation.input";
const OBSERVATION_OUTPUT = "langfuse.observation.output";
const OBSERVATION_MODEL = "langfuse.observation.model.name";
const OBSERVATION_MODEL_PARAMETERS = "langfuse.observation.model.parameters";
const OBSERVATION_METADATA = "langfuse.observation.metadata";
const METADATA_INSTRUCTIONS = `${OBSERVATION_METADATA}.instructions`;
const METADATA_TOOLS = `${OBSERVATION_METADATA}.tools`;
const OBSERVATION_USAGE_DETAILS = "langfuse.observation.usage_details";
const OBSERVATION_COST_DETAILS = "langfuse.observation.cost_details";
const OBSERVATION_LEVEL = "langfuse.observation.level";
const OBSERVATION_STATUS_MESSAGE = "langfuse.observation.status_message";
// Metadata keys Langfuse's server reads as the trace's session / user / tags,
// from observation or trace metadata.
const METADATA_SESSION_ID = "langfuse_session_id";
const METADATA_USER_ID = "langfuse_user_id";
const METADATA_TAGS = "langfuse_tags";
const METADATA_TRACE_KEYS = new Set([
  METADATA_SESSION_ID,
  METADATA_USER_ID,
  METADATA_TAGS,
]);

const LLM_OBSERVATION_TYPES = new Set([
  "generation",
  "completion",
  "embedding",
]);
const TOOL_OBSERVATION_TYPES = new Set(["tool"]);

// OTel `SpanStatusCode.ERROR`.
const STATUS_CODE_ERROR = 2;

type Json = Record<string, any>;

/**
 * Attributes for Laminar's copy of a span. `undefined` removes one: a
 * `langfuse.*` value already carried by the Laminar attributes it was
 * converted to, which Laminar would otherwise store (and bill) twice.
 */
export type Translated = Record<string, AttributeValue | undefined>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const firstNumber = (obj: Json, ...keys: string[]): number | undefined => {
  for (const key of keys) {
    const value = asNumber(obj[key]);
    if (value !== undefined) return value;
  }
  return undefined;
};

/** Sum of the numeric values whose key matches; undefined if none does. */
const sumMatching = (
  obj: Json,
  matches: (key: string) => boolean,
): number | undefined => {
  let total: number | undefined;
  for (const [key, value] of Object.entries(obj)) {
    const n = asNumber(value);
    if (n !== undefined && matches(key.toLowerCase())) {
      total = (total ?? 0) + n;
    }
  }
  return total;
};

const nestedNumber = (
  obj: Json,
  parents: string[],
  key: string,
): number | undefined => {
  for (const parent of parents) {
    const nested = obj[parent];
    if (isObject(nested)) {
      const value = asNumber(nested[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
};

/** Anthropic's own cache fields: not included in `input`, but not `input_*`. */
const ANTHROPIC_CACHE_KEYS = [
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
];

const isInputDetail = (key: string): boolean =>
  (key.startsWith("input_") && key !== "input_tokens") ||
  ANTHROPIC_CACHE_KEYS.includes(key);

const isOutputDetail = (key: string): boolean =>
  key.startsWith("output_") && key !== "output_tokens";

/** `input` / `output` with the matching details, which Langfuse keeps apart. */
const withDetails = (
  obj: Json,
  base: "input" | "output",
): number | undefined => {
  const value = asNumber(obj[base]);
  if (value === undefined) return undefined;
  const isDetail = base === "input" ? isInputDetail : isOutputDetail;
  return value + (sumMatching(obj, isDetail) ?? 0);
};

/**
 * Token counts from `langfuse.observation.usage_details`.
 *
 * Langfuse's integrations report `input` / `output` WITHOUT their details:
 * `@langfuse/openai` subtracts every `prompt_tokens_details` entry from
 * `prompt_tokens` and reports it as `input_<key>` (`input_cached_tokens`),
 * `@langfuse/langchain` does the same (`input_cache_read`,
 * `output_reasoning`). Laminar's backend wants the totals (it subtracts cache
 * tokens itself), so every `input_*` / `output_*` key is added back, and so are
 * Anthropic's cache fields, which users pass under their original names. The
 * OpenAI-style shapes (`prompt_tokens`, `input_tokens`, ...) are already
 * totals and are taken as they are.
 */
export const usageAttributes = (
  usageRaw: unknown,
): Record<string, AttributeValue> => {
  const usage = parseJson(usageRaw);
  if (!isObject(usage)) return {};
  const out: Record<string, AttributeValue> = {};

  const input =
    withDetails(usage, "input") ??
    firstNumber(usage, "prompt_tokens", "input_tokens", "promptTokens");
  const output =
    withDetails(usage, "output") ??
    firstNumber(
      usage,
      "completion_tokens",
      "output_tokens",
      "completionTokens",
    );
  const total =
    firstNumber(usage, "total", "total_tokens", "totalTokens") ??
    (input !== undefined || output !== undefined
      ? (input ?? 0) + (output ?? 0)
      : undefined);

  const cacheRead =
    sumMatching(
      usage,
      (k) => k.includes("cache_read") || k.includes("cached"),
    ) ??
    nestedNumber(
      usage,
      ["prompt_tokens_details", "input_tokens_details"],
      "cached_tokens",
    );
  const cacheWrite = sumMatching(
    usage,
    (k) => k.includes("cache_creation") || k.includes("cache_write"),
  );
  const reasoning =
    sumMatching(usage, (k) => k.includes("reasoning")) ??
    nestedNumber(
      usage,
      ["completion_tokens_details", "output_tokens_details"],
      "reasoning_tokens",
    );

  if (input !== undefined) out[LaminarAttributes.INPUT_TOKEN_COUNT] = input;
  if (output !== undefined) out[LaminarAttributes.OUTPUT_TOKEN_COUNT] = output;
  if (total !== undefined) out[LaminarAttributes.TOTAL_TOKEN_COUNT] = total;
  if (cacheRead !== undefined) {
    out[GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] = cacheRead;
  }
  if (cacheWrite !== undefined) {
    out[GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS] = cacheWrite;
  }
  if (reasoning !== undefined) {
    out[GEN_AI_USAGE_REASONING_OUTPUT_TOKENS] = reasoning;
  }
  return out;
};

/**
 * Costs from `langfuse.observation.cost_details`, only when present. Like the
 * usage, `input` / `output` come without the cost of their details.
 */
export const costAttributes = (
  costRaw: unknown,
): Record<string, AttributeValue> => {
  const cost = parseJson(costRaw);
  if (!isObject(cost)) return {};
  const out: Record<string, AttributeValue> = {};
  const input = withDetails(cost, "input");
  const output = withDetails(cost, "output");
  const total =
    asNumber(cost.total) ??
    (input !== undefined || output !== undefined
      ? (input ?? 0) + (output ?? 0)
      : undefined);
  if (input !== undefined) out[LaminarAttributes.INPUT_COST] = input;
  if (output !== undefined) out[LaminarAttributes.OUTPUT_COST] = output;
  if (total !== undefined) out[LaminarAttributes.TOTAL_COST] = total;
  return out;
};

/** A string metadata value; @langfuse/* 6.x JSON-encodes it, 4.x / 5.x don't. */
const metadataString = (value: unknown): string | undefined => {
  const parsed = parseJson(value);
  const s = typeof parsed === "string" ? parsed : value;
  return typeof s === "string" && s ? s : undefined;
};

/**
 * Request parameters from `langfuse.observation.model.parameters`.
 * `@langfuse/openai` records the Responses API's `reasoning` from the response
 * into the observation metadata instead, i.e. the effort that was applied
 * (a default when the request set none), so it goes to the response key.
 */
export const modelParameterAttributes = (attrs: Attributes): Translated => {
  const { attributes, rest } = requestParameterAttributes(
    parseJson(attrs[OBSERVATION_MODEL_PARAMETERS]),
  );
  const out: Translated = { ...attributes };
  // Only the parameters that have no request attribute stay.
  if (rest !== undefined && Object.keys(attributes).length > 0) {
    out[OBSERVATION_MODEL_PARAMETERS] =
      Object.keys(rest).length > 0 ? toJson(rest) : undefined;
  }
  const reasoning = parseJson(attrs[`${OBSERVATION_METADATA}.reasoning`]);
  if (isObject(reasoning) && typeof reasoning.effort === "string") {
    out["gen_ai.response.reasoning.level"] = reasoning.effort;
  }
  return out;
};

/**
 * The provider, which Langfuse records only through LangChain's
 * `ls_provider` observation metadata. `@langfuse/openai` records none: the
 * client's base URL may point at any OpenAI-compatible API.
 */
export const providerAttributes = (
  attrs: Attributes,
): Record<string, AttributeValue> => {
  const provider = metadataString(attrs[`${OBSERVATION_METADATA}.ls_provider`]);
  if (!provider) return {};
  return {
    [LaminarAttributes.PROVIDER]: LS_PROVIDER_ALIASES[provider] ?? provider,
  };
};

// Responses API request keys `langfuse` SDKs record next to `input`.
const RESPONSES_PROMPT_KEYS = new Set([
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
]);

/**
 * Split a Langfuse LLM input into (messages, tool definitions).
 * - chat (`@langfuse/openai`, `@langfuse/langchain`): a bare message list, or
 *   `{messages, tools|functions, tool_choice}`;
 * - Responses API: `@langfuse/openai` records only the `input` (a string or
 *   an item list; tools and instructions go to the observation metadata),
 *   Python's `langfuse.openai` `{input, tools, tool_choice, ...}`.
 * A bare string (manual generations) is a user message.
 */
export const splitLlmInput = (
  inputRaw: unknown,
): { messages: unknown[]; tools?: unknown } | undefined => {
  const parsed = parseJson(inputRaw);
  if (typeof parsed === "string") {
    return parsed
      ? { messages: [{ role: "user", content: parsed }] }
      : undefined;
  }
  if (Array.isArray(parsed)) return { messages: parsed };
  if (!isObject(parsed)) return undefined;
  const tools = parsed.tools ?? parsed.functions;
  if (Array.isArray(parsed.messages)) {
    return { messages: parsed.messages, tools };
  }
  if (
    "input" in parsed &&
    Object.keys(parsed).every((k) => RESPONSES_PROMPT_KEYS.has(k))
  ) {
    const input = parsed.input;
    let messages: unknown[];
    if (typeof input === "string") {
      messages = [{ role: "user", content: input }];
    } else if (Array.isArray(input)) {
      messages = [...input];
    } else {
      return undefined;
    }
    if (typeof parsed.instructions === "string" && parsed.instructions) {
      messages.unshift({ role: "system", content: parsed.instructions });
    }
    return { messages, tools };
  }
  return undefined;
};

/**
 * Older `@langfuse/langchain` inlines tool definitions into the message list
 * as `role: "tool"` messages whose content is the definition (OpenAI
 * `{type: "function", function}` or Anthropic `{name, input_schema}`). Pull
 * them out into the tool definitions.
 */
export const splitLangchainToolDefinitions = (
  messages: unknown[],
): { messages: unknown[]; tools: unknown[] } => {
  const kept: unknown[] = [];
  const tools: unknown[] = [];
  for (const msg of messages) {
    if (isObject(msg) && msg.role === "tool" && isObject(msg.content)) {
      const content = msg.content;
      if (content.type === "function" && isObject(content.function)) {
        tools.push(content.function);
        continue;
      }
      if ("input_schema" in content && "name" in content) {
        tools.push(content);
        continue;
      }
    }
    kept.push(msg);
  }
  return { messages: kept, tools };
};

/**
 * A Langfuse LLM output as a list, before `normalizeMessages`: one message
 * (chat), a string (`@langfuse/openai`'s streamed chat text and Responses
 * `output_text`), or Responses API output items (a list, or the only item).
 */
export const llmOutputMessages = (
  outputRaw: unknown,
): unknown[] | undefined => {
  const parsed = parseJson(outputRaw);
  if (Array.isArray(parsed)) return parsed;
  if (isObject(parsed)) return [parsed];
  if (typeof parsed === "string" && parsed) {
    return [{ role: "assistant", content: parsed }];
  }
  return undefined;
};

/**
 * A metadata value. @langfuse/* 6.x JSON-encodes every value, so there a
 * JSON-encoded primitive is decoded; 4.x and 5.x write strings raw, and a raw
 * "12345" or "true" must stay a string.
 */
const decodeMetadataValue = (
  value: unknown,
  jsonEncoded: boolean,
): AttributeValue | undefined => {
  if (!jsonEncoded || typeof value !== "string") {
    return value as AttributeValue | undefined;
  }
  const parsed = parseJson(value);
  if (
    typeof parsed === "string" ||
    typeof parsed === "number" ||
    typeof parsed === "boolean"
  ) {
    return parsed;
  }
  return value;
};

/**
 * The first non-empty id, like Langfuse's server. A number counts, as its
 * text: 6.x JSON-encodes a metadata `12345` as `"12345"`, which decodes to a
 * number, and Langfuse's server keeps such a value as text.
 */
const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    const id = typeof value === "number" ? String(value) : value;
    if (typeof id === "string" && id) return id;
  }
  return undefined;
};

/**
 * Tags the way Langfuse's server reads them: an array, a JSON array (the
 * `langfuse_tags` metadata key), a comma-separated string, or one tag.
 */
const parseTags = (value: unknown): string[] | undefined => {
  let parsed = parseJson(value);
  // A JSON array in a JSON-encoded (6.x) metadata value.
  if (typeof parsed === "string" && parsed.trim().startsWith("[")) {
    parsed = parseJson(parsed);
  }
  let tags: string[];
  if (Array.isArray(parsed)) {
    tags = parsed.filter((t) => t !== null && t !== undefined).map(String);
  } else if (typeof value === "string") {
    const text = typeof parsed === "string" ? parsed : value;
    tags = text
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  } else {
    return undefined;
  }
  return tags.length > 0 ? Array.from(new Set(tags)) : undefined;
};

/** `prefix` as one JSON object and `prefix.*` keys, the latter winning. */
const metadataAttributes = (
  attrs: Attributes,
  prefix: string,
  jsonEncoded: boolean,
): Record<string, AttributeValue> => {
  const out: Record<string, AttributeValue> = {};
  const parsed = parseJson(attrs[prefix]);
  if (isObject(parsed)) {
    for (const [key, value] of Object.entries(parsed)) {
      const v =
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
          ? value
          : toJson(value);
      if (v !== undefined) out[key] = v;
    }
  }
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith(`${prefix}.`)) {
      const v = decodeMetadataValue(value, jsonEncoded);
      if (v !== undefined) out[key.slice(prefix.length + 1)] = v;
    }
  }
  return out;
};

/**
 * Langfuse's trace session / user / tags / metadata → Laminar association
 * properties, from the attributes Langfuse's server reads them from:
 * `propagateAttributes` / `updateTrace` keys, the older `langfuse.session.id`
 * / `langfuse.user.id`, and the `langfuse_session_id` / `langfuse_user_id` /
 * `langfuse_tags` metadata keys (documented for Python's `langfuse.openai`).
 *
 * Observation metadata becomes trace metadata on the root span only, as in
 * Langfuse; elsewhere it stays as its raw `langfuse.*` attribute.
 */
export const traceAttributes = (
  attrs: Attributes,
  jsonEncodedMetadata: boolean,
  isRoot: boolean,
): Record<string, AttributeValue> => {
  const out: Record<string, AttributeValue> = {};
  // Both metadata forms (one JSON object and `.*` keys), decoded. The
  // `langfuse_*` keys are read from them, so a key that is left out of
  // Laminar's metadata below always became the session, user or tags.
  const traceMetadata = metadataAttributes(
    attrs,
    TRACE_METADATA,
    jsonEncodedMetadata,
  );
  const observationMetadata = metadataAttributes(
    attrs,
    OBSERVATION_METADATA,
    jsonEncodedMetadata,
  );

  // In Langfuse's server's order of precedence.
  const sessionId = firstString(
    attrs[TRACE_COMPAT_SESSION_ID],
    attrs[TRACE_SESSION_ID],
    observationMetadata[METADATA_SESSION_ID],
    traceMetadata[METADATA_SESSION_ID],
  );
  if (sessionId) out[SESSION_ID] = sessionId;
  const userId = firstString(
    attrs[TRACE_COMPAT_USER_ID],
    attrs[TRACE_USER_ID],
    observationMetadata[METADATA_USER_ID],
    traceMetadata[METADATA_USER_ID],
  );
  if (userId) out[USER_ID] = userId;
  const tags = [
    attrs[TRACE_TAGS],
    observationMetadata[METADATA_TAGS],
    traceMetadata[METADATA_TAGS],
  ]
    .map(parseTags)
    .find((t) => t !== undefined);
  if (tags) out[`${ASSOCIATION_PROPERTIES}.tags`] = tags;

  const metadata = {
    ...traceMetadata,
    ...(isRoot ? observationMetadata : {}),
  };
  for (const [key, value] of Object.entries(metadata)) {
    if (!METADATA_TRACE_KEYS.has(key)) {
      out[`${ASSOCIATION_PROPERTIES}.metadata.${key}`] = value;
    }
  }
  return out;
};

const ioAttributes = (attrs: Attributes, isLlm: boolean): Translated => {
  const out: Translated = {};
  const setJson = (key: string, value: unknown) => {
    const json = toJson(value);
    if (json !== undefined) out[key] = json;
  };

  // Either way the `langfuse.*` key the value came from is dropped.
  const inputKey =
    attrs[OBSERVATION_INPUT] !== undefined ? OBSERVATION_INPUT : TRACE_INPUT;
  const inputRaw = attrs[inputKey];
  let inputHandled = false;
  if (isLlm && inputRaw !== undefined) {
    const split = splitLlmInput(inputRaw);
    if (split) {
      const lc = splitLangchainToolDefinitions(split.messages);
      const messages = normalizeMessages(lc.messages, false);
      // `@langfuse/openai` records only a Responses call's `input`; its
      // instructions and tools land in the observation metadata, taken from
      // the response.
      const instructions = metadataString(attrs[METADATA_INSTRUCTIONS]);
      if (instructions) {
        messages.unshift({ role: "system", content: instructions });
        out[METADATA_INSTRUCTIONS] = undefined;
      }
      setJson(GEN_AI_INPUT_MESSAGES, messages);
      const nonEmpty = (v: unknown) =>
        Array.isArray(v) && v.length > 0 ? v : undefined;
      let tools = nonEmpty(split.tools) ?? nonEmpty(lc.tools);
      if (!tools) {
        tools = nonEmpty(parseJson(attrs[METADATA_TOOLS]));
        if (tools) out[METADATA_TOOLS] = undefined;
      }
      if (tools) setJson(GEN_AI_TOOL_DEFINITIONS, tools);
      inputHandled = true;
    }
  }
  if (!inputHandled && typeof inputRaw === "string" && inputRaw) {
    out[SPAN_INPUT] = inputRaw;
    inputHandled = true;
  }
  if (inputHandled) out[inputKey] = undefined;

  const outputKey =
    attrs[OBSERVATION_OUTPUT] !== undefined ? OBSERVATION_OUTPUT : TRACE_OUTPUT;
  const outputRaw = attrs[outputKey];
  let outputHandled = false;
  if (isLlm && outputRaw !== undefined) {
    const messages = llmOutputMessages(outputRaw);
    if (messages) {
      setJson(GEN_AI_OUTPUT_MESSAGES, normalizeMessages(messages, true));
      outputHandled = true;
    }
  }
  if (!outputHandled && typeof outputRaw === "string" && outputRaw) {
    out[SPAN_OUTPUT] = outputRaw;
    outputHandled = true;
  }
  if (outputHandled) out[outputKey] = undefined;
  return out;
};

export interface TranslatedSpan {
  /** Set on Laminar's copy; `undefined` removes the attribute from it. */
  attributes: Translated;
  /** Set when Laminar's copy must carry a synthesized `exception` event. */
  errorMessage?: string;
}

const majorVersion = (version: string | undefined): number =>
  version === undefined ? NaN : parseInt(version.split(".")[0], 10);

/**
 * Translate a finished Langfuse span. `attrs` are the span's own attributes,
 * which are never modified; the result is added on top of them on Laminar's
 * copy, so every raw `langfuse.*` attribute is kept. `hasParent` is whether
 * the span has a parent span; Langfuse's server treats one without a parent
 * (or forced with `langfuse.internal.as_root`) as the trace root.
 */
export const translateLangfuseSpan = (
  attrs: Attributes,
  status: { code?: number; message?: string } | undefined,
  bridgeVersion: string | undefined,
  hasParent = true,
): TranslatedSpan => {
  const out: Translated = {
    [SPAN_BRIDGE_NAME]: "langfuse",
  };
  if (bridgeVersion) out[SPAN_BRIDGE_VERSION] = bridgeVersion;

  const obsType = attrs[OBSERVATION_TYPE];
  const type = typeof obsType === "string" ? obsType.toLowerCase() : undefined;
  const isLlm = type !== undefined && LLM_OBSERVATION_TYPES.has(type);
  out[SPAN_TYPE] = isLlm
    ? "LLM"
    : type !== undefined && TOOL_OBSERVATION_TYPES.has(type)
      ? "TOOL"
      : "DEFAULT";

  const model = attrs[OBSERVATION_MODEL];
  if (typeof model === "string" && model) {
    out[LaminarAttributes.REQUEST_MODEL] = model;
    out[LaminarAttributes.RESPONSE_MODEL] = model;
    out[OBSERVATION_MODEL] = undefined;
  }
  const usage = usageAttributes(attrs[OBSERVATION_USAGE_DETAILS]);
  if (Object.keys(usage).length > 0) out[OBSERVATION_USAGE_DETAILS] = undefined;
  const cost = costAttributes(attrs[OBSERVATION_COST_DETAILS]);
  if (Object.keys(cost).length > 0) out[OBSERVATION_COST_DETAILS] = undefined;

  Object.assign(
    out,
    providerAttributes(attrs),
    modelParameterAttributes(attrs),
    usage,
    cost,
    ioAttributes(attrs, isLlm),
    traceAttributes(
      attrs,
      majorVersion(bridgeVersion) >= 6,
      !hasParent || String(attrs[AS_ROOT]) === "true",
    ),
  );

  // Langfuse never records exception events: a throw inside
  // `startActiveObservation` sets the OTel status, one inside `observe()`
  // sets `langfuse.observation.level`. Laminar only marks a span failed
  // through an `exception` event.
  let errorMessage: string | undefined;
  if (attrs[OBSERVATION_LEVEL] === "ERROR") {
    const msg = attrs[OBSERVATION_STATUS_MESSAGE];
    errorMessage =
      typeof msg === "string" && msg ? msg : (status?.message ?? "");
  } else if (status?.code === STATUS_CODE_ERROR) {
    const msg = attrs[OBSERVATION_STATUS_MESSAGE];
    errorMessage = status.message || (typeof msg === "string" ? msg : "");
  }
  return { attributes: out, errorMessage };
};
