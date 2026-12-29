/**
 * Coding agents' session files to ATIF with Laminar's extension
 * (`spec/lmnr-atif`). Takes the files' contents and never reads one itself, so
 * it also runs in a browser.
 */

export {
  type ClaudeCodeSession,
  type ClaudeCodeSubagent,
  convertClaudeCodeSession,
} from "./claude-code";
export {
  type CodexRollout,
  type CodexRolloutInfo,
  type CodexSession,
  convertCodexSession,
  readCodexRolloutInfo,
} from "./codex";
export { detectFormat, type SessionFormat } from "./detect";
export type {
  ConvertedSession,
  ConvertOptions,
  Producer,
  SessionTurn,
  Trajectory,
} from "./types";
