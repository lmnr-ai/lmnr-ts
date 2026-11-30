/**
 * GenAI attributes the bridges write: usage keys, LangChain provider aliases
 * and the request parameter mapping. Port of lmnr-python's
 * `bridges/shared/attributes.py`; keep the two in step.
 */
import { type AttributeValue } from "@opentelemetry/api";

type Json = Record<string, any>;

// GenAI semconv usage keys; app-server normalizes these. Cache and reasoning
// counts are subsets of the input / output token counts.
export const GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS =
  "gen_ai.usage.cache_read.input_tokens";
export const GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS =
  "gen_ai.usage.cache_write.input_tokens";
export const GEN_AI_USAGE_REASONING_OUTPUT_TOKENS =
  "gen_ai.usage.reasoning.output_tokens";

// Model parameter keys (Langfuse `modelParameters`, LangChain invocation
// params, a wrapper's request kwargs) → the request attributes Laminar's own
// instrumentations write. The first key present wins (the max-token aliases);
// the rest are returned unmapped.
const NUMBER_MODEL_PARAMETERS: [string, string][] = [
  ["temperature", "gen_ai.request.temperature"],
  ["top_p", "gen_ai.request.top_p"],
  ["top_k", "gen_ai.request.top_k"],
  ["max_tokens", "gen_ai.request.max_tokens"],
  ["max_completion_tokens", "gen_ai.request.max_tokens"],
  ["max_output_tokens", "gen_ai.request.max_tokens"],
  ["frequency_penalty", "gen_ai.request.frequency_penalty"],
  ["presence_penalty", "gen_ai.request.presence_penalty"],
  ["seed", "gen_ai.request.seed"],
  ["n", "gen_ai.request.choice.count"],
];
const STRING_MODEL_PARAMETERS: [string, string][] = [
  ["reasoning_effort", "gen_ai.request.reasoning.level"],
  ["reasoning_summary", "gen_ai.request.reasoning_summary"],
  ["service_tier", "gen_ai.request.service_tier"],
];

// LangChain's `ls_provider` values that differ from the provider names in
// Laminar's model prices.
export const LS_PROVIDER_ALIASES: Record<string, string> = {
  amazon_bedrock: "bedrock",
  google_vertexai: "vertex_ai",
  google_genai: "gemini",
};

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * Request attributes from a parsed model parameters object, and the
 * parameters left unmapped (undefined when `params` isn't an object). Same as
 * lmnr-python's `model_parameter_attributes`.
 */
export const requestParameterAttributes = (
  params: unknown,
): { attributes: Record<string, AttributeValue>; rest: Json | undefined } => {
  const attributes: Record<string, AttributeValue> = {};
  if (!isObject(params)) return { attributes, rest: undefined };
  const rest: Json = { ...params };
  for (const [key, attr] of NUMBER_MODEL_PARAMETERS) {
    const value = asNumber(rest[key]);
    if (value !== undefined && !(attr in attributes)) {
      attributes[attr] = value;
      delete rest[key];
    }
  }
  for (const [key, attr] of STRING_MODEL_PARAMETERS) {
    const value = rest[key];
    if (typeof value === "string" && value) {
      attributes[attr] = value;
      delete rest[key];
    }
  }
  const stop = typeof rest.stop === "string" ? [rest.stop] : rest.stop;
  if (
    Array.isArray(stop) &&
    stop.length > 0 &&
    stop.every((s) => typeof s === "string")
  ) {
    attributes["gen_ai.request.stop_sequences"] = stop;
    delete rest.stop;
  }
  return { attributes, rest };
};
