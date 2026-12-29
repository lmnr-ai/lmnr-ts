import { statSync } from "node:fs";
import { resolve } from "node:path";

import {
  AGENT_NAMES,
  detectFormat,
  type SessionFormat,
} from "@lmnr-ai/agent-sessions";
import {
  filesIn,
  type openAgents,
  readHead,
  type SessionFile,
} from "@lmnr-ai/agent-sessions/node";

import { invalidTrajectorySource } from "../../errors";

export const FORMATS: SessionFormat[] = ["atif", ...AGENT_NAMES];

const ATIF_SUFFIXES = [".json", ".jsonl"];

export type Agents = ReturnType<typeof openAgents>;

/** Something to push: an ATIF file, or one of an agent's sessions. */
export interface Source {
  format: SessionFormat;
  file: SessionFile;
}

export interface FoundSources {
  sources: Source[];
  /** Files in the directories that hold no trajectory of the format asked. */
  unrecognized: number;
}

const sourcesIn = (
  format: SessionFormat,
  file: SessionFile,
  agents: Agents,
): Source[] => {
  const files = format === "atif" ? [file] : agents[format].sessionsIn(file);
  return files.map((own) => ({ format, file: own }));
};

/** Of a file in a directory. One that can't be read must not stop the others. */
const formatOf = (path: string, agents: Agents): SessionFormat | undefined => {
  try {
    return detectFormat(readHead(path));
  } catch {
    return AGENT_NAMES.find((name) => agents[name].isNamedLikeOwn(path));
  }
};

/**
 * The trajectories in files and directories. A file named directly must hold
 * one; what a directory has besides them is only counted.
 */
export const findSources = (
  paths: string[],
  agents: Agents,
  { from, sinceMs = 0 }: { from?: SessionFormat; sinceMs?: number },
): FoundSources => {
  const found = new Map<string, Source[]>();
  let unrecognized = 0;
  const suffixes = [
    ...ATIF_SUFFIXES,
    ...Object.values(agents).flatMap((agent) => agent.suffixes),
  ];
  for (const given of paths) {
    const path = resolve(given);
    const stats = statSync(path, { throwIfNoEntry: false });
    if (!stats) {
      throw invalidTrajectorySource(`No such file or directory: ${given}`);
    }
    if (!stats.isDirectory()) {
      const format = detectFormat(readHead(path));
      if (!format || (from && format !== from)) {
        throw invalidTrajectorySource(
          format
            ? `${given} is a ${format} file, not ${from}`
            : `${given} is not in a known format (${from ?? FORMATS.join(", ")})`,
        );
      }
      const file = { path, modifiedMs: stats.mtimeMs };
      const sources = sourcesIn(format, file, agents);
      // Converting a part of another session, like a subagent, says so.
      found.set(path, sources.length > 0 ? sources : [{ format, file }]);
      continue;
    }
    for (const entry of filesIn(path, suffixes)) {
      const file = { path: entry, modifiedMs: statSync(entry).mtimeMs };
      if (file.modifiedMs < sinceMs) {
        continue;
      }
      const format = formatOf(entry, agents);
      if (!format || (from && format !== from)) {
        unrecognized += 1;
        continue;
      }
      const sources = sourcesIn(format, file, agents);
      found.set(
        entry,
        sources.filter((source) => source.file.modifiedMs >= sinceMs),
      );
    }
  }
  return { sources: [...found.values()].flat(), unrecognized };
};
