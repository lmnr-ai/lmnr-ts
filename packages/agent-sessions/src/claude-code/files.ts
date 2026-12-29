import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

import type { AgentFiles, SessionFile } from "../agent-files";
import { filesIn, readText } from "../files";
import { parseJson } from "../json";
import type { ConvertedSession, ConvertOptions } from "../types";
import { type ClaudeCodeSubagent, convertClaudeCodeSession } from "./convert";

/** A file per session: `~/.claude/projects/<project>/<session>.jsonl` */
export class ClaudeCodeFiles implements AgentFiles {
  readonly suffixes = [".jsonl"];

  folder(): string {
    const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    return join(home, "projects");
  }

  isNamedLikeOwn(): boolean {
    // Any `.jsonl` is.
    return false;
  }

  sessionsIn(file: SessionFile): SessionFile[] {
    return basename(file.path).startsWith("agent-") ? [] : [file];
  }

  convert({ path }: SessionFile, options: ConvertOptions): ConvertedSession {
    const session = { text: readText(path), subagents: readSubagents(path) };
    return convertClaudeCodeSession(session, options);
  }
}

/** `<session>/subagents/agent-*.jsonl`, each with a `.meta.json`. */
const readSubagents = (sessionPath: string): ClaudeCodeSubagent[] => {
  const directory = join(
    dirname(sessionPath),
    basename(sessionPath, extname(sessionPath)),
    "subagents",
  );
  if (!existsSync(directory)) {
    return [];
  }
  const subagents: ClaudeCodeSubagent[] = [];
  for (const path of filesIn(directory, [".jsonl"])) {
    const metaPath = path.replace(/\.jsonl$/, ".meta.json");
    // Without it nothing says which call started the agent.
    if (existsSync(metaPath)) {
      subagents.push({
        agentId: basename(path, ".jsonl").replace(/^agent-/, ""),
        text: readText(path),
        meta: parseJson(readText(metaPath)),
      });
    }
  }
  return subagents;
};
