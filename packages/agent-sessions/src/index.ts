/**
 * Coding agents' session files to ATIF with Laminar's extension
 * (`spec/lmnr-atif`). Takes the files' contents and never reads one itself, so
 * it also runs in a browser. `./node` finds and reads the files.
 */

export {
  type ClaudeCodeSession,
  type ClaudeCodeSubagent,
  convertClaudeCodeSession,
} from "./claude-code/convert";
export {
  type CodexRollout,
  type CodexSession,
  convertCodexSession,
} from "./codex/convert";
export { AGENT_NAMES, detectFormat } from "./detect";
export type {
  AgentName,
  ConvertedSession,
  ConvertOptions,
  Producer,
  SessionFormat,
  SessionTurn,
  Trajectory,
} from "./types";
