/** Session files are the agents' internal JSON: read any field defensively. */

export type Json = Record<string, any>;

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

export const num = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export const lastOf = <T>(items: T[]): T | undefined => items[items.length - 1];

/** Epoch milliseconds of an ISO timestamp. */
export const timeOf = (value: unknown): number | undefined => {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
};

/** Parses text that should be JSON; `undefined` when it isn't. */
export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * The objects of a JSONL file. Skips lines that don't parse: the agent may be
 * in the middle of writing the last one.
 */
export const parseRows = (text: string): Json[] => {
  const rows: Json[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    const row = parseJson(text.slice(start, end));
    if (isObject(row)) {
      rows.push(row);
    }
    start = end + 1;
  }
  return rows;
};
