import { isObject, parseRows, str } from "./json";

export type SessionFormat = "atif" | "claude-code" | "codex";

const ATIF_VERSION = /"schema_version"\s*:\s*"ATIF-v\d/;

/**
 * What a file holds, from its first part (a few hundred kilobytes are enough).
 * `undefined` when it is none of the formats.
 */
export const detectFormat = (head: string): SessionFormat | undefined => {
  const rows = parseRows(head);
  // Agents' rows first: a session can quote an ATIF file.
  if (rows[0]?.type === "session_meta" && isObject(rows[0].payload)) {
    return "codex";
  }
  const isClaudeRow = rows.some(
    (row) =>
      (row.type === "user" || row.type === "assistant") &&
      isObject(row.message) &&
      str(row.uuid) &&
      str(row.sessionId),
  );
  if (isClaudeRow) {
    return "claude-code";
  }
  return ATIF_VERSION.test(head) ? "atif" : undefined;
};
