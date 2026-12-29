import { readFile } from "node:fs/promises";

import type { InlineSignal } from "@lmnr-ai/client";
import { errorMessage } from "@lmnr-ai/types";
import { parse as parseYaml } from "yaml";

/**
 * Reads a signals file: YAML or JSON, either a list or `{signals: [...]}`.
 * Only the shape is checked here; the server validates each signal.
 */
export const loadSignals = async (path: string): Promise<InlineSignal[]> => {
  let parsed: unknown;
  try {
    parsed = parseYaml(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read signals from ${path}: ${errorMessage(error)}`,
    );
  }
  const list =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { signals?: unknown }).signals
      : parsed;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(
      `${path} must hold a non-empty list of signals, or {signals: [...]}`,
    );
  }
  if (list.some((signal) => typeof signal !== "object" || signal === null)) {
    throw new Error(`${path}: each signal must be an object`);
  }
  const signals = list as InlineSignal[];
  // YAML reads an unquoted 42 or true as a number or a boolean.
  if (signals.some((signal) => typeof signal.name !== "string")) {
    throw new Error(
      `${path}: each signal needs a text "name"; put one like 42 or true in quotes`,
    );
  }
  return signals;
};

/** The file's signal called `name`, or its only one when no name is given. */
export const pickSignal = (
  signals: InlineSignal[],
  name: string | undefined,
  path: string,
): InlineSignal => {
  const matches =
    name === undefined ? signals : signals.filter((s) => s?.name === name);
  if (matches.length === 1) return matches[0];
  const names = signals.map((s) => `"${s?.name}"`).join(", ");
  throw new Error(
    name === undefined
      ? `${path} has ${signals.length} signals. Pass the name of one: ${names}`
      : matches.length === 0
        ? `${path} has no signal named "${name}". It has: ${names}`
        : `${path} has ${matches.length} signals named "${name}"`,
  );
};
