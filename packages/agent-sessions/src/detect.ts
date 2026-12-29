import { isClaudeCodeSession } from "./claude-code/convert";
import { isCodexSession } from "./codex/convert";
import { type Json, parseRows } from "./json";
import type { AgentName, SessionFormat } from "./types";

/** Whether the first rows of a file are a session of the agent. */
const SIGNATURES: Record<AgentName, (rows: Json[]) => boolean> = {
  codex: isCodexSession,
  "claude-code": isClaudeCodeSession,
};
const ATIF_VERSION = /"schema_version"\s*:\s*"ATIF-v\d/;

export const AGENT_NAMES = Object.keys(SIGNATURES).sort() as AgentName[];

/**
 * What a file holds, from its first part (a few hundred kilobytes are enough).
 * `undefined` when it is none of the formats.
 */
export const detectFormat = (head: string): SessionFormat | undefined => {
  const rows = parseRows(head);
  // Agents' rows first: a session can quote an ATIF file.
  const agent = AGENT_NAMES.find((name) => SIGNATURES[name](rows));
  return agent ?? (ATIF_VERSION.test(head) ? "atif" : undefined);
};
