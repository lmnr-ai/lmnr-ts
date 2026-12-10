/**
 * OpenInference semantic conventions: attribute names and the helpers that
 * read openinference's flat, indexed attribute layout
 * (`llm.input_messages.0.message.role`,
 * `llm.output_messages.0.message.contents.1.message_content.text`,
 * `llm.tools.0.tool.json_schema`). The names are the public spec
 * (`@arizeai/openinference-semantic-conventions`), duplicated so no bridge
 * needs the package. Port of lmnr-python's `bridges/shared/openinference.py`;
 * keep the two in step.
 */
import { type Attributes } from "@opentelemetry/api";

import { parseJson } from "../../../utils";

type Json = Record<string, any>;

export const OI_SPAN_KIND = "openinference.span.kind";
export const OI_INPUT_VALUE = "input.value";
export const OI_INPUT_MIME_TYPE = "input.mime_type";
export const OI_OUTPUT_VALUE = "output.value";
export const OI_OUTPUT_MIME_TYPE = "output.mime_type";
export const OI_MIME_TYPE_TEXT = "text/plain";

export const OI_LLM_MODEL_NAME = "llm.model_name";
export const OI_LLM_REQUEST_MODEL_NAME = "llm.request.model_name";
export const OI_LLM_RESPONSE_MODEL_NAME = "llm.response.model_name";
export const OI_LLM_PROVIDER = "llm.provider";
export const OI_LLM_SYSTEM = "llm.system";
export const OI_LLM_INVOCATION_PARAMETERS = "llm.invocation_parameters";
export const OI_LLM_INPUT_MESSAGES = "llm.input_messages";
export const OI_LLM_OUTPUT_MESSAGES = "llm.output_messages";
export const OI_LLM_PROMPTS = "llm.prompts";
export const OI_LLM_CHOICES = "llm.choices";
export const OI_LLM_TOOLS = "llm.tools";
export const OI_TOKEN_PROMPT = "llm.token_count.prompt";
export const OI_TOKEN_COMPLETION = "llm.token_count.completion";
export const OI_TOKEN_TOTAL = "llm.token_count.total";
export const OI_TOKEN_CACHE_READ = "llm.token_count.prompt_details.cache_read";
export const OI_TOKEN_CACHE_WRITE =
  "llm.token_count.prompt_details.cache_write";
export const OI_TOKEN_REASONING =
  "llm.token_count.completion_details.reasoning";
export const OI_COST_PROMPT = "llm.cost.prompt";
export const OI_COST_COMPLETION = "llm.cost.completion";
export const OI_COST_TOTAL = "llm.cost.total";

export const OI_EMBEDDING_MODEL_NAME = "embedding.model_name";
export const OI_EMBEDDING_INVOCATION_PARAMETERS =
  "embedding.invocation_parameters";
export const OI_RETRIEVAL_DOCUMENTS = "retrieval.documents";

export const OI_SESSION_ID = "session.id";
export const OI_USER_ID = "user.id";
export const OI_METADATA = "metadata";
export const OI_TAGS = "tag.tags";

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isIndex = (segment: string | undefined): boolean =>
  segment !== undefined && /^\d+$/.test(segment);

/**
 * Assign `value` into `container` following a dotted openinference path:
 * numeric segments index into arrays (grown with placeholder objects), named
 * ones into objects.
 */
const assignPath = (container: Json, segments: string[], value: unknown) => {
  let cur: any = container;
  segments.forEach((segment, i) => {
    if (cur === undefined) return;
    const last = i === segments.length - 1;
    const next = segments[i + 1];
    if (isIndex(segment)) {
      if (!Array.isArray(cur)) {
        cur = undefined;
        return;
      }
      const index = Number(segment);
      while (cur.length <= index) cur.push({});
      if (last) {
        cur[index] = value;
      } else {
        if (typeof cur[index] !== "object" || cur[index] === null) {
          cur[index] = isIndex(next) ? [] : {};
        }
        cur = cur[index];
      }
    } else {
      if (!isObject(cur)) {
        cur = undefined;
        return;
      }
      if (last) {
        cur[segment] = value;
      } else {
        if (typeof cur[segment] !== "object" || cur[segment] === null) {
          cur[segment] = isIndex(next) ? [] : {};
        }
        cur = cur[segment];
      }
    }
  });
};

/**
 * Reassemble openinference's flat indexed attributes under `prefix` into a
 * list of objects, ordered by leading index:
 * `llm.input_messages.1.message.tool_calls.0.tool_call.function.name` becomes
 * `[_, {message: {tool_calls: [{tool_call: {function: {name}}}]}}]`. Leaf
 * values (JSON strings such as tool arguments) are left as they are.
 */
export const collectIndexed = (attrs: Attributes, prefix: string): Json[] => {
  const byIndex = new Map<number, Json>();
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.startsWith(`${prefix}.`)) continue;
    const segments = key.slice(prefix.length + 1).split(".");
    if (!isIndex(segments[0])) continue;
    const index = Number(segments[0]);
    let container = byIndex.get(index);
    if (!container) {
      container = {};
      byIndex.set(index, container);
    }
    assignPath(container, segments.slice(1), value);
  }
  return [...byIndex.keys()]
    .sort((a, b) => a - b)
    .map((i) => byIndex.get(i) as Json);
};

/**
 * One reassembled openinference message (`{message: {role, content |
 * contents, tool_calls, tool_call_id, name, function_call_name, ...}}`) as an
 * OpenAI-style message, with tool calls as `tool_call` content parts.
 * `normalizeMessages` takes it from there.
 */
export const messageToGenAI = (raw: Json): Json => {
  const msg = isObject(raw.message) ? raw.message : raw;
  const out: Json = { role: msg.role || "assistant" };
  if (msg.content !== undefined && msg.content !== null) {
    out.content = msg.content;
  } else if (Array.isArray(msg.contents)) {
    out.content = msg.contents;
  }

  if (Array.isArray(msg.tool_calls)) {
    const converted: Json[] = [];
    for (const tc of msg.tool_calls) {
      const inner = isObject(tc) ? (tc.tool_call ?? tc) : undefined;
      if (!isObject(inner)) continue;
      const fn = isObject(inner.function) ? inner.function : {};
      converted.push({
        id: inner.id ?? null,
        type: "tool_call",
        name: fn.name ?? null,
        arguments: fn.arguments ?? null,
      });
    }
    if (converted.length > 0) {
      const existing = out.content;
      if (Array.isArray(existing)) {
        out.content = [...existing, ...converted];
      } else if (typeof existing === "string") {
        out.content = [{ type: "text", text: existing }, ...converted];
      } else {
        out.content = converted;
      }
    }
  }

  if (msg.function_call_name != null) {
    out.function_call = {
      name: msg.function_call_name,
      arguments: msg.function_call_arguments_json,
    };
  }
  if (msg.tool_call_id != null) out.tool_call_id = msg.tool_call_id;
  if (msg.name != null) out.name = msg.name;
  return out;
};

/**
 * One reassembled `llm.tools.N` entry as a tool definition: the parsed
 * `tool.json_schema` (the provider's own tool shape), else the tool object.
 */
export const toolToGenAI = (raw: Json): unknown => {
  const tool = isObject(raw.tool) ? raw.tool : raw;
  if ("json_schema" in tool) return parseJson(tool.json_schema);
  return tool;
};
