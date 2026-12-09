/**
 * openinference span attributes → Laminar's. Pure functions; no span state.
 *
 * The input is the attributes of a finished span as openinference wrote them
 * (any `@arizeai/openinference-instrumentation-*`, `@arizeai/phoenix-otel`,
 * openinference-core's `withSpan` / `traceChain` helpers). The output is what
 * to set on Laminar's copy, with `undefined` for the keys to remove from it.
 * Port of lmnr-python's `bridges/openinference/translate.py`; keep the two in
 * step.
 */
import { type Attributes, type AttributeValue } from "@opentelemetry/api";

import { parseJson, toJson } from "../../../utils";
import {
  ASSOCIATION_PROPERTIES,
  LaminarAttributes,
  SESSION_ID,
  SPAN_INPUT,
  SPAN_OUTPUT,
  SPAN_TYPE,
  USER_ID,
} from "../../tracing/attributes";
import {
  GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
  requestParameterAttributes,
} from "../shared/attributes";
import { normalizeMessages } from "../shared/messages";
import {
  collectIndexed,
  messageToGenAI,
  OI_COST_COMPLETION,
  OI_COST_PROMPT,
  OI_COST_TOTAL,
  OI_EMBEDDING_INVOCATION_PARAMETERS,
  OI_EMBEDDING_MODEL_NAME,
  OI_INPUT_MIME_TYPE,
  OI_INPUT_VALUE,
  OI_LLM_CHOICES,
  OI_LLM_INPUT_MESSAGES,
  OI_LLM_INVOCATION_PARAMETERS,
  OI_LLM_MODEL_NAME,
  OI_LLM_OUTPUT_MESSAGES,
  OI_LLM_PROMPTS,
  OI_LLM_PROVIDER,
  OI_LLM_REQUEST_MODEL_NAME,
  OI_LLM_RESPONSE_MODEL_NAME,
  OI_LLM_SYSTEM,
  OI_LLM_TOOLS,
  OI_METADATA,
  OI_MIME_TYPE_TEXT,
  OI_OUTPUT_MIME_TYPE,
  OI_OUTPUT_VALUE,
  OI_RETRIEVAL_DOCUMENTS,
  OI_SESSION_ID,
  OI_SPAN_KIND,
  OI_TAGS,
  OI_TOKEN_CACHE_READ,
  OI_TOKEN_CACHE_WRITE,
  OI_TOKEN_COMPLETION,
  OI_TOKEN_PROMPT,
  OI_TOKEN_REASONING,
  OI_TOKEN_TOTAL,
  OI_USER_ID,
  toolToGenAI,
} from "../shared/openinference";

type Json = Record<string, any>;

/** Set on Laminar's copy; `undefined` removes the attribute from it. */
export type Translated = Record<string, AttributeValue | undefined>;

// openinference.span.kind → Laminar span type. Every other kind (CHAIN,
// AGENT, RETRIEVER, RERANKER, GUARDRAIL, EVALUATOR, PROMPT, UNKNOWN) is
// DEFAULT.
const SPAN_TYPES: Record<string, string> = {
  LLM: "LLM",
  EMBEDDING: "LLM",
  TOOL: "TOOL",
};

// `llm.provider` / `llm.system` values → Laminar's price providers, where they
// differ. `llm.system` wins only for `vertexai`, which `llm.provider`
// (`google`) can't tell apart from Gemini.
const PROVIDER_ALIASES: Record<string, string> = {
  google: "gemini",
  vertexai: "vertex_ai",
  aws: "bedrock",
  amazon: "bedrock",
  mistralai: "mistral",
};

const TOKEN_ATTRIBUTES: [string, string][] = [
  [OI_TOKEN_PROMPT, LaminarAttributes.INPUT_TOKEN_COUNT],
  [OI_TOKEN_COMPLETION, LaminarAttributes.OUTPUT_TOKEN_COUNT],
  [OI_TOKEN_TOTAL, LaminarAttributes.TOTAL_TOKEN_COUNT],
  [OI_TOKEN_CACHE_READ, GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS],
  [OI_TOKEN_CACHE_WRITE, GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS],
  [OI_TOKEN_REASONING, GEN_AI_USAGE_REASONING_OUTPUT_TOKENS],
  [OI_COST_PROMPT, LaminarAttributes.INPUT_COST],
  [OI_COST_COMPLETION, LaminarAttributes.OUTPUT_COST],
  [OI_COST_TOTAL, LaminarAttributes.TOTAL_COST],
];

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const provider = (attrs: Attributes): string | undefined => {
  const system = attrs[OI_LLM_SYSTEM];
  if (typeof system === "string" && system.toLowerCase() === "vertexai") {
    return PROVIDER_ALIASES.vertexai;
  }
  for (const key of [OI_LLM_PROVIDER, OI_LLM_SYSTEM]) {
    const value = attrs[key];
    if (
      typeof value === "string" &&
      value &&
      value.toLowerCase() !== "unknown"
    ) {
      const lower = value.toLowerCase();
      return PROVIDER_ALIASES[lower] ?? lower;
    }
  }
  return undefined;
};

const dropFamily = (attrs: Attributes, prefix: string, out: Translated) => {
  for (const key of Object.keys(attrs)) {
    if (key.startsWith(`${prefix}.`)) out[key] = undefined;
  }
};

/**
 * Request attributes from `key`'s parameters. Only the parameters with no
 * request attribute stay in it; `tools` goes too when `dropTools` (the JS
 * instrumentations copy the tool definitions there).
 */
const convertModelParameters = (
  attrs: Attributes,
  key: string,
  out: Translated,
  dropTools = false,
) => {
  const { attributes, rest } = requestParameterAttributes(
    parseJson(attrs[key]),
  );
  Object.assign(out, attributes);
  if (rest === undefined) return;
  const dropped = dropTools && rest.tools !== undefined;
  if (dropped) delete rest.tools;
  if (Object.keys(attributes).length > 0 || dropped) {
    out[key] = Object.keys(rest).length > 0 ? toJson(rest) : undefined;
  }
};

/**
 * Token counts and costs. openinference's prompt count already includes
 * cached tokens (`prompt_details` is a breakdown of it), which is what
 * `gen_ai.usage.input_tokens` means to app-server.
 */
const usage = (attrs: Attributes, out: Translated) => {
  for (const [source, target] of TOKEN_ATTRIBUTES) {
    const value = asNumber(attrs[source]);
    if (value !== undefined) {
      out[target] = value;
      out[source] = undefined;
    }
  }
  const input = out[LaminarAttributes.INPUT_TOKEN_COUNT];
  const output = out[LaminarAttributes.OUTPUT_TOKEN_COUNT];
  if (
    out[LaminarAttributes.TOTAL_TOKEN_COUNT] === undefined &&
    (input !== undefined || output !== undefined)
  ) {
    out[LaminarAttributes.TOTAL_TOKEN_COUNT] =
      ((input as number | undefined) ?? 0) +
      ((output as number | undefined) ?? 0);
  }
};

/**
 * Completions API prompts (`llm.prompts.N.prompt.text`) or choices
 * (`llm.choices.N.completion.text`) as messages.
 */
const texts = (
  attrs: Attributes,
  prefix: string,
  role: string,
  field: string,
): Json[] =>
  collectIndexed(attrs, prefix)
    .map((item) => (isObject(item[field]) ? item[field].text : undefined))
    .filter((text): text is string => typeof text === "string")
    .map((content) => ({ role, content }));

/**
 * Model, provider, parameters, usage, messages and tool definitions of an LLM
 * / EMBEDDING span. Returns whether input / output messages were written.
 */
const llm = (attrs: Attributes, out: Translated): [boolean, boolean] => {
  const model = attrs[OI_LLM_MODEL_NAME] || attrs[OI_EMBEDDING_MODEL_NAME];
  const requestModel = attrs[OI_LLM_REQUEST_MODEL_NAME] || model;
  const responseModel = attrs[OI_LLM_RESPONSE_MODEL_NAME] || model;
  if (typeof requestModel === "string" && requestModel) {
    out[LaminarAttributes.REQUEST_MODEL] = requestModel;
  }
  if (typeof responseModel === "string" && responseModel) {
    out[LaminarAttributes.RESPONSE_MODEL] = responseModel;
  }
  if (out[LaminarAttributes.REQUEST_MODEL] !== undefined) {
    for (const key of [
      OI_LLM_MODEL_NAME,
      OI_LLM_REQUEST_MODEL_NAME,
      OI_LLM_RESPONSE_MODEL_NAME,
      OI_EMBEDDING_MODEL_NAME,
    ]) {
      if (typeof attrs[key] === "string") out[key] = undefined;
    }
  }
  const system = provider(attrs);
  if (system) out[LaminarAttributes.PROVIDER] = system;
  const tools = collectIndexed(attrs, OI_LLM_TOOLS)
    .map(toolToGenAI)
    .filter((tool) => tool !== undefined && tool !== null && tool !== "");
  if (tools.length > 0) {
    out["gen_ai.tool.definitions"] = toJson(tools);
    dropFamily(attrs, OI_LLM_TOOLS, out);
  }
  convertModelParameters(
    attrs,
    OI_LLM_INVOCATION_PARAMETERS,
    out,
    tools.length > 0,
  );
  convertModelParameters(attrs, OI_EMBEDDING_INVOCATION_PARAMETERS, out);
  usage(attrs, out);

  let inputs: Json[] = collectIndexed(attrs, OI_LLM_INPUT_MESSAGES).map(
    messageToGenAI,
  );
  if (inputs.length === 0)
    inputs = texts(attrs, OI_LLM_PROMPTS, "user", "prompt");
  if (inputs.length > 0) {
    out["gen_ai.input.messages"] = toJson(normalizeMessages(inputs, false));
    dropFamily(attrs, OI_LLM_INPUT_MESSAGES, out);
    dropFamily(attrs, OI_LLM_PROMPTS, out);
  }
  let outputs: Json[] = collectIndexed(attrs, OI_LLM_OUTPUT_MESSAGES).map(
    messageToGenAI,
  );
  if (outputs.length === 0) {
    outputs = texts(attrs, OI_LLM_CHOICES, "assistant", "completion");
  }
  if (outputs.length > 0) {
    out["gen_ai.output.messages"] = toJson(normalizeMessages(outputs, true));
    dropFamily(attrs, OI_LLM_OUTPUT_MESSAGES, out);
    dropFamily(attrs, OI_LLM_CHOICES, out);
  }
  return [inputs.length > 0, outputs.length > 0];
};

/**
 * `input.value` / `output.value` as Laminar's `lmnr.span.input/output`, which
 * app-server parses as JSON. A `text/plain` value is encoded as a JSON
 * string, so `"42"` stays text.
 */
const payload = (
  value: AttributeValue | undefined,
  mimeType: AttributeValue | undefined,
): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (mimeType === OI_MIME_TYPE_TEXT || typeof value !== "string") {
    return toJson(value);
  }
  return value;
};

const documents = (attrs: Attributes, prefix: string): Json[] =>
  collectIndexed(attrs, prefix)
    .map((item) => (isObject(item.document) ? item.document : item))
    .filter(isObject)
    .map((doc) =>
      "metadata" in doc ? { ...doc, metadata: parseJson(doc.metadata) } : doc,
    );

/**
 * `input.value` / `output.value` → `lmnr.span.input` / `output`, unless GenAI
 * messages already carry the payload. The raw value is dropped either way:
 * on LLM spans it is the whole request / response, which the messages, tool
 * definitions and request attributes replace.
 */
const io = (
  attrs: Attributes,
  out: Translated,
  hasInput: boolean,
  hasOutput: boolean,
) => {
  for (const [valueKey, mimeKey, written, target] of [
    [OI_INPUT_VALUE, OI_INPUT_MIME_TYPE, hasInput, SPAN_INPUT],
    [OI_OUTPUT_VALUE, OI_OUTPUT_MIME_TYPE, hasOutput, SPAN_OUTPUT],
  ] as [string, string, boolean, string][]) {
    if (!(valueKey in attrs)) continue;
    if (!written && !(target in attrs)) {
      const value = payload(attrs[valueKey], attrs[mimeKey]);
      if (value === undefined) continue;
      out[target] = value;
    }
    out[valueKey] = undefined;
    if (mimeKey in attrs) out[mimeKey] = undefined;
  }
  // Retriever spans that record documents but no output value.
  if (out[SPAN_OUTPUT] === undefined && !(OI_OUTPUT_VALUE in attrs)) {
    const docs = documents(attrs, OI_RETRIEVAL_DOCUMENTS);
    if (docs.length > 0) {
      out[SPAN_OUTPUT] = toJson(docs);
      dropFamily(attrs, OI_RETRIEVAL_DOCUMENTS, out);
    }
  }
};

/**
 * `setSession` / `setUser` / `setMetadata` / `setTags` (and Python's
 * `using_*`) as Laminar association properties. The raw attributes stay.
 */
const associationProperties = (attrs: Attributes, out: Translated) => {
  for (const [source, target] of [
    [OI_SESSION_ID, SESSION_ID],
    [OI_USER_ID, USER_ID],
  ]) {
    let value: unknown = attrs[source];
    if (typeof value === "number" && Number.isFinite(value)) {
      value = String(value);
    }
    if (typeof value === "string" && value) out[target] = value;
  }
  let tags: unknown = attrs[OI_TAGS];
  if (typeof tags === "string") tags = parseJson(tags);
  if (Array.isArray(tags)) {
    const list = [
      ...new Set(tags.filter((t) => t !== null && t !== undefined).map(String)),
    ];
    if (list.length > 0) out[`${ASSOCIATION_PROPERTIES}.tags`] = list;
  }
  const metadata = parseJson(attrs[OI_METADATA]);
  if (isObject(metadata)) {
    for (const [key, value] of Object.entries(metadata)) {
      if (value === null || value === undefined) continue;
      out[`${ASSOCIATION_PROPERTIES}.metadata.${key}`] =
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
          ? value
          : toJson(value);
    }
  }
};

/**
 * Laminar attributes for an openinference span's attributes, plus
 * `undefined` for the keys to drop from Laminar's copy. Never throws; a span
 * it can't read gets no translation.
 */
export const translateOpenInferenceAttributes = (
  attrs: Attributes,
): Translated => {
  const out: Translated = {};
  try {
    const rawKind = attrs[OI_SPAN_KIND];
    const kind =
      typeof rawKind === "string" ? rawKind.toUpperCase() : undefined;
    let hasInput = false;
    let hasOutput = false;
    if (kind !== undefined) {
      // An explicit DEFAULT keeps app-server from typing a span LLM because
      // it carries a model name (an AGENT span with `llm.model_name`, say).
      out[SPAN_TYPE] = SPAN_TYPES[kind] ?? "DEFAULT";
    }
    if (kind === "LLM" || kind === "EMBEDDING") {
      [hasInput, hasOutput] = llm(attrs, out);
    }
    io(attrs, out, hasInput, hasOutput);
    associationProperties(attrs, out);
  } catch {
    return {};
  }
  // Keys the span never had need no removal.
  for (const [key, value] of Object.entries(out)) {
    if (value === undefined && !(key in attrs)) delete out[key];
  }
  return out;
};
