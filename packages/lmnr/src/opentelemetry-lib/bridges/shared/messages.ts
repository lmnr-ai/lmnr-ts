/**
 * LLM input / output messages in Laminar's shape, for every bridge. Port of
 * lmnr-python's `bridges/shared/messages.py`; keep the two in step.
 */
type Json = Record<string, any>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const TEXT_PART_TYPES = new Set(["text", "input_text", "output_text"]);
// Responses API items that hold an assistant tool call, and their results.
const RESPONSES_CALL_TYPES = new Set(["function_call", "custom_tool_call"]);
const RESPONSES_CALL_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
]);

const toolCallPart = (id: unknown, name: unknown, args: unknown): Json => ({
  type: "tool_call",
  id: id ?? null,
  name: name ?? null,
  arguments: args ?? null,
});

/** Summary (else raw reasoning) text of a Responses API reasoning item. */
const reasoningText = (item: Json): string => {
  for (const key of ["summary", "content"]) {
    const blocks = item[key];
    if (!Array.isArray(blocks)) continue;
    const texts = blocks
      .filter((b) => isObject(b) && typeof b.text === "string")
      .map((b) => b.text as string);
    if (texts.length > 0) return texts.join("\n\n");
  }
  return "";
};

/**
 * One content part in Laminar's shape (`text`, `reasoning`, `tool_call`); an
 * empty list drops it. Unknown parts are kept as they are.
 */
const normalizePart = (part: unknown): unknown[] => {
  if (typeof part === "string") return [{ type: "text", text: part }];
  if (!isObject(part)) return [part];
  const kind = part.type;
  if (TEXT_PART_TYPES.has(kind) && typeof part.text === "string") {
    return [{ type: "text", text: part.text }];
  }
  if (kind === "tool_call") {
    // LangChain names the arguments `args`.
    const args = "arguments" in part ? part.arguments : part.args;
    return [toolCallPart(part.id, part.name, args)];
  }
  if (kind === "tool_use") {
    return [toolCallPart(part.id, part.name, part.input)];
  }
  if (RESPONSES_CALL_TYPES.has(kind)) {
    const args = "arguments" in part ? part.arguments : part.input;
    return [toolCallPart(part.call_id || part.id, part.name, args)];
  }
  if (kind === "reasoning" || kind === "thinking") {
    let text = kind === "reasoning" ? part.text : part.thinking;
    if (typeof text !== "string") text = reasoningText(part);
    return text ? [{ type: "reasoning", text }] : [];
  }
  if (kind === "redacted_thinking") return [];
  // openinference message contents: `{message_content: {type, text}}`, and
  // `{message_content: {type: "tool_use"}, tool_call: {...}}` for Anthropic.
  if (kind === undefined && isObject(part.message_content)) {
    if (isObject(part.tool_call)) {
      const fn = isObject(part.tool_call.function)
        ? part.tool_call.function
        : {};
      return [toolCallPart(part.tool_call.id, fn.name, fn.arguments)];
    }
    if (part.message_content.type === "tool_use") return [];
    return normalizePart(part.message_content);
  }
  return [part];
};

/**
 * Drop repeated tool calls (same id) within one message: LangChain keeps a
 * call both in the content blocks (Anthropic `tool_use`, Responses
 * `function_call`) and in `tool_calls`.
 */
const dedupeToolCalls = (parts: unknown[]): unknown[] => {
  const seen = new Set<string>();
  return parts.filter((part) => {
    if (!isObject(part) || part.type !== "tool_call") return true;
    if (typeof part.id !== "string" || !part.id) return true;
    if (seen.has(part.id)) return false;
    seen.add(part.id);
    return true;
  });
};

/**
 * Content parts as message content. A single text part becomes a string, so
 * `"hi"` and `[{type: "text", text: "hi"}]` hash the same.
 */
const collapse = (parts: unknown[]): unknown => {
  const only = parts[0];
  if (
    parts.length === 1 &&
    isObject(only) &&
    only.type === "text" &&
    Object.keys(only).length === 2 &&
    "text" in only
  ) {
    return only.text;
  }
  return parts;
};

const normalizeContent = (content: unknown): unknown =>
  Array.isArray(content)
    ? collapse(dedupeToolCalls(content.flatMap(normalizePart)))
    : content;

/**
 * A chat message as `{role, content, tool_call_id?, name?}`; provider extras
 * (`refusal`, `annotations`, LangChain's `additional_kwargs`, ...) are
 * dropped so a turn's output equals its copy in the next call's history.
 * Anthropic `tool_result` parts become `tool` messages.
 */
const normalizeMessage = (msg: Json, isOutput: boolean): Json[] => {
  let role = msg.role;
  if (role === "model" || (role == null && isOutput)) role = "assistant";
  const content = msg.content;
  let parts: unknown[] | undefined = Array.isArray(content)
    ? content.flatMap(normalizePart)
    : undefined;

  const calls: unknown[] = [];
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (isObject(tc) && isObject(tc.function)) {
        calls.push(
          toolCallPart(tc.id, tc.function.name, tc.function.arguments),
        );
      } else if (isObject(tc) && tc.type === undefined && "name" in tc) {
        // LangChain `{id, name, args}`.
        calls.push(...normalizePart({ ...tc, type: "tool_call" }));
      } else {
        calls.push(...normalizePart(tc));
      }
    }
  }
  if (isObject(msg.function_call)) {
    calls.push(
      toolCallPart(null, msg.function_call.name, msg.function_call.arguments),
    );
  }
  if (calls.length > 0) {
    parts ??=
      typeof content === "string" && content
        ? [{ type: "text", text: content }]
        : [];
    parts.push(...calls);
  }

  const results: Json[] = [];
  if (parts !== undefined && role === "user") {
    const rest: unknown[] = [];
    for (const part of parts) {
      if (isObject(part) && part.type === "tool_result") {
        results.push({
          role: "tool",
          content: normalizeContent(part.content),
          tool_call_id: part.tool_use_id ?? null,
        });
      } else {
        rest.push(part);
      }
    }
    parts = rest;
    if (results.length > 0 && parts.length === 0) return results;
  }

  const out: Json = {
    role: role ?? null,
    content:
      parts !== undefined
        ? collapse(dedupeToolCalls(parts))
        : (content ?? null),
  };
  for (const key of ["tool_call_id", "name"]) {
    if (msg[key] != null) out[key] = msg[key];
  }
  return [...results, out];
};

/**
 * Bring LLM input / output messages to Laminar's shape: `{role, content}`,
 * where content is a string or a list of `text`, `reasoning` and `tool_call`
 * (`{id, name, arguments}`) parts, and a tool result is
 * `{role: "tool", content, tool_call_id}`.
 *
 * Covers OpenAI chat (`tool_calls`), Responses API items (`function_call`,
 * `function_call_output`, `reasoning`, `message`), LangChain (`args`) and
 * Anthropic (`tool_use`, `tool_result`, `thinking`). Inputs and outputs go
 * through the same rules, so an assistant turn is identical in the call that
 * produced it and in the next call's history (app-server dedups messages by
 * hash). Consecutive Responses API items of one assistant turn (reasoning,
 * calls, the assistant message) are merged into one assistant message.
 * Same rules as lmnr-python's `normalize_messages`.
 */
export const normalizeMessages = (
  messages: unknown[],
  isOutput: boolean,
): unknown[] => {
  const out: unknown[] = [];
  const turns: Json[] = [];
  // Parts of the open Responses assistant turn.
  let turn: unknown[] | undefined;
  const openTurn = (): unknown[] => {
    if (turn === undefined) {
      turn = [];
      const message = { role: "assistant", content: turn };
      out.push(message);
      turns.push(message);
    }
    return turn;
  };

  for (const item of messages) {
    if (!isObject(item)) {
      out.push(item);
      turn = undefined;
      continue;
    }
    const kind = item.type;
    if (
      !("role" in item) &&
      (RESPONSES_CALL_TYPES.has(kind) ||
        kind === "reasoning" ||
        (typeof kind === "string" && kind.endsWith("_call")))
    ) {
      openTurn().push(...normalizePart(item));
      continue;
    }
    if (RESPONSES_CALL_OUTPUT_TYPES.has(kind)) {
      out.push({
        role: "tool",
        content: normalizeContent(item.output),
        tool_call_id: item.call_id ?? null,
      });
      turn = undefined;
      continue;
    }
    if (
      "role" in item ||
      (isOutput && ("content" in item || "tool_calls" in item))
    ) {
      const normalized = normalizeMessage(item, isOutput);
      const last = normalized[normalized.length - 1];
      if (
        normalized.length === 1 &&
        last.role === "assistant" &&
        (turn !== undefined || kind === "message")
      ) {
        const content = last.content;
        if (Array.isArray(content)) openTurn().push(...content);
        else if (content != null) openTurn().push(...normalizePart(content));
        continue;
      }
      out.push(...normalized);
      turn = undefined;
      continue;
    }
    out.push(item);
    turn = undefined;
  }

  for (const message of turns) {
    message.content = collapse(dedupeToolCalls(message.content));
  }
  return out;
};
