/**
 * Parse the signal flags into a request body. Domain rules (column allowlists,
 * sample-rate bounds, field-name regex) live in app-server; duplicating them
 * here drifted from the server and the UI, and a 400 `{error}` is already shown
 * verbatim by `SignalsResource` (`handleErrorMessage`).
 */

import type {
  SignalFields,
  SignalFilter,
  SignalRunMode,
  SignalTrigger,
} from "@lmnr-ai/types";

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseJsonArg = (raw: string, what: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${what} is not valid JSON: ${raw.slice(0, 200)}`);
  }
};

/**
 * `--schema` as the request's payload part. `{"fields": {...}}` is sent as
 * top-level `fields`; the server checks them. A JSON Schema
 * (`{"properties": {...}}`), for schemas written before, is sent as
 * `structuredOutput`, which the server converts to fields; servers older than
 * `fields` take only this. Its `type` and `required` may be omitted: they
 * default to `"object"` and every property, as both servers expect.
 */
export const parseSchema = (
  raw: string,
): { fields: SignalFields } | { structuredOutput: Record<string, unknown> } => {
  const parsed = parseJsonArg(raw, "--schema");
  if (!isPlainObject(parsed)) {
    throw new Error(
      '--schema must be a JSON object like {"fields":{"<name>":{...}}}',
    );
  }
  if (isPlainObject(parsed.fields)) {
    return { fields: parsed.fields as SignalFields };
  }
  if (isPlainObject(parsed.properties)) {
    return {
      structuredOutput: {
        ...parsed,
        type: parsed.type ?? "object",
        required: parsed.required ?? Object.keys(parsed.properties),
      },
    };
  }
  throw new Error('--schema must carry a "fields" object');
};

/**
 * Collector for repeatable flags. Must NOT be paired with a commander default of
 * `[]`: the handler would then always receive an array, so an absent flag would
 * read as "passed empty" and `signal update --prompt x` would clear the signal's
 * filters instead of leaving them alone.
 */
export const collectFlag = (val: string, prev: string[] = []): string[] => [
  ...prev,
  val,
];

export const TRIGGER_KINDS = ["root-span-finished", "span-name"] as const;

export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/**
 * `--span-name` without `--trigger span-name` is an error rather than an implied
 * kind switch: inferring it would let a typo'd kind quietly change when the
 * signal fires.
 */
export const parseTrigger = (
  kind: string | undefined,
  spanNames: string[],
): SignalTrigger | undefined => {
  if (kind === undefined) {
    if (spanNames.length > 0) {
      throw new Error("--span-name requires --trigger span-name");
    }
    return undefined;
  }
  if (!(TRIGGER_KINDS as readonly string[]).includes(kind)) {
    throw new Error(
      `--trigger must be one of ${TRIGGER_KINDS.join(", ")} (got "${kind}")`,
    );
  }
  if (kind !== "span-name" && spanNames.length > 0) {
    throw new Error(
      `--span-name only applies to --trigger span-name, not ${kind}`,
    );
  }

  if (kind === "root-span-finished") return { type: "rootSpanFinished" };

  const names = spanNames
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) {
    throw new Error(
      "--trigger span-name requires at least one --span-name, " +
        "or the signal would never fire",
    );
  }
  return { type: "spanName", spanNames: names };
};

/**
 * Filters stay `{column, operator, value}` JSON so new operators and richer
 * value types need no CLI change. Only the wire shape is checked here.
 */
export const parseFilter = (raw: string): SignalFilter => {
  const parsed = parseJsonArg(raw, "--filter");
  if (!isPlainObject(parsed)) {
    throw new Error(
      '--filter must be a JSON object like {"column":"total_token_count",' +
        '"operator":"gt","value":"1000"}',
    );
  }
  if (typeof parsed.column !== "string" || parsed.column.trim().length === 0) {
    throw new Error('--filter must carry a non-empty "column" string');
  }
  if (
    typeof parsed.operator !== "string" ||
    parsed.operator.trim().length === 0
  ) {
    throw new Error('--filter must carry a non-empty "operator" string');
  }
  if (parsed.value === undefined) {
    throw new Error('--filter must carry a "value"');
  }

  // Spread so any additional keys a future filter shape carries reach the server
  // untouched instead of being silently dropped here.
  return {
    ...parsed,
    column: parsed.column,
    operator: parsed.operator,
  } as SignalFilter;
};

export const RUN_MODES = ["llm", "optimized"] as const;

/** `--run-mode`, or the `mode` of a signals file, which can also be `decision`. */
export const parseRunMode = (
  raw: string | undefined,
  what: string,
): SignalRunMode => {
  if (raw === undefined) {
    throw new Error(
      `${what} is required: "optimized" (recommended when every field is a ` +
        'boolean, an enum or a score) or "llm"',
    );
  }
  if (raw === "decision") {
    throw new Error(
      `${what} "decision" is only for \`signal run\`. A stored signal can be ` +
        '"optimized", which adds the LLM for answers marked "explain"',
    );
  }
  if (!(RUN_MODES as readonly string[]).includes(raw)) {
    throw new Error(
      `${what} must be one of ${RUN_MODES.join(", ")} (got "${raw}")`,
    );
  }
  return raw as SignalRunMode;
};

/** The 1-95 range is enforced server-side. */
export const parseSampleRate = (raw: string): number => {
  const n = Number(raw);
  // `Number("")` is 0; `Number("abc")` is NaN.
  if (raw.trim() === "" || !Number.isInteger(n)) {
    throw new Error("--sample-rate must be an integer");
  }
  return n;
};

export const validateName = (name: string): string => {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error("Signal name is required");
  }
  return trimmed;
};

export const validatePrompt = (prompt: string): string => {
  if (prompt.trim().length === 0) {
    throw new Error("Signal prompt is required");
  }
  return prompt;
};
