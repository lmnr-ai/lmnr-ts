import type { ConvertedSession, ConvertOptions } from "./types";

export interface SessionFile {
  path: string;
  modifiedMs: number;
}

/**
 * Where an agent keeps its sessions, and how to read them. Used for one run: it
 * can remember what it read.
 */
export interface AgentFiles {
  /** Endings of the names of its files. */
  readonly suffixes: string[];
  /** The folder in the user's home that has all its sessions. */
  folder(): string;
  /**
   * Whether the name alone says that a file is this agent's. One that can't be
   * read is then reported instead of skipped.
   */
  isNamedLikeOwn(path: string): boolean;
  /**
   * The sessions a file of this agent holds. None when it is a part of another
   * file's, such as a subagent. A database holds many: `convert` gets back what
   * this returns, so it can say which one.
   */
  sessionsIn(file: SessionFile): SessionFile[];
  /** Reads a session, with the other files it goes with. */
  convert(session: SessionFile, options: ConvertOptions): ConvertedSession;
}
