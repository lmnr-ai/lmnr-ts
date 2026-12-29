/** Finds and reads the session files. Needs Node.js, unlike the main entry. */

import type { AgentFiles } from "./agent-files";
import { ClaudeCodeFiles } from "./claude-code/files";
import { CodexFiles } from "./codex/files";
import type { AgentName } from "./types";

export type { AgentFiles, SessionFile } from "./agent-files";
export { filesIn, readHead, readText } from "./files";

/** Every agent's files, for one run. */
export const openAgents = (): Record<AgentName, AgentFiles> => ({
  "claude-code": new ClaudeCodeFiles(),
  codex: new CodexFiles(),
});
