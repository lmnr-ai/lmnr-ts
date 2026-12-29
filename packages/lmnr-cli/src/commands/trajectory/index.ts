import { existsSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";

import type { ConvertedSession, SessionFormat } from "@lmnr-ai/agent-sessions";
import { openAgents, readText } from "@lmnr-ai/agent-sessions/node";
import {
  LaminarApiError,
  type LaminarClient,
  type TrajectoryUploadResult,
} from "@lmnr-ai/client";
import { errorMessage } from "@lmnr-ai/types";

import { version } from "../../../package.json";
import { buildLaminarClient } from "../../auth/client";
import { resolveAuth } from "../../auth/resolve";
import type { GlobalOpts } from "../../auth/with-client";
import {
  confirmationRequired,
  invalidTrajectorySource,
  trajectoriesFailed,
} from "../../errors";
import { initializeLogger } from "../../utils/logger";
import { emitErr, outputJson, printData } from "../../utils/output";
import { renderTable } from "../../utils/table";
import { parseSince } from "./since";
import { type Agents, findSources, type Source } from "./sources";

const logger = initializeLogger();

const DEFAULT_SINCE = "7d";
/** An agent that hasn't written for this long isn't on a turn anymore. */
const IDLE_MS = 60 * 60 * 1000;
/** Small enough to see progress; one larger trajectory goes alone. */
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
/** The server's own limit is 25 MB for a request. */
const MAX_TRAJECTORY_BYTES = 24 * 1024 * 1024;
const ATTEMPTS = 3;
const RETRY_MS = 2000;

export interface TrajectoryPushOpts extends GlobalOpts {
  from?: SessionFormat;
  since?: string;
  dryRun?: boolean;
  yes?: boolean;
}

type Status = TrajectoryUploadResult["status"] | "ready" | "unfinished";

/** A trace that was or would be stored, or why it wasn't. */
interface Outcome extends Omit<TrajectoryUploadResult, "index" | "status"> {
  path: string;
  format: SessionFormat;
  /** `ready` in a dry run. `unfinished`: a turn the agent is still on. */
  status: Status;
}

/** What a file will be stored as. */
interface Plan {
  source: Source;
  session?: Omit<ConvertedSession, "trajectory">;
  error?: string;
}

/** The session as a trajectory. An ATIF file is one already, sent as it is. */
const convert = (
  { format, file }: Source,
  agents: Agents,
): ConvertedSession | undefined =>
  format === "atif"
    ? undefined
    : agents[format].convert(file, {
        producer: { name: "lmnr-cli", version },
        mayGrow: Date.now() - file.modifiedMs < IDLE_MS,
      });

/** Converts a session only to say what is in it: all of them may not fit. */
const planOf = (source: Source, agents: Agents): Plan => {
  try {
    const converted = convert(source, agents);
    if (!converted) {
      return { source };
    }
    const { trajectory: _, ...session } = converted;
    return { source, session };
  } catch (error) {
    return { source, error: errorMessage(error) };
  }
};

/** Whether there is something to send. */
const isReady = ({ session, error }: Plan): boolean =>
  !error && (!session || session.turns.length > 0);

const countOf = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

const readSources = (
  paths: string[],
  agents: Agents,
  opts: TrajectoryPushOpts,
) => {
  if (paths.length > 0) {
    if (opts.since !== undefined) {
      throw invalidTrajectorySource("--since can't be used with a path");
    }
    return findSources(paths, agents, { from: opts.from });
  }
  if (!opts.from || opts.from === "atif") {
    throw invalidTrajectorySource(
      "Nothing to push. Name files or directories, or an agent whose sessions " +
        "to push:\n" +
        "  lmnr-cli trajectory push ./trajectories\n" +
        "  lmnr-cli trajectory push --from claude-code",
    );
  }
  const sinceMs = parseSince(opts.since ?? DEFAULT_SINCE, Date.now());
  if (sinceMs === null) {
    throw invalidTrajectorySource(
      `Invalid --since "${opts.since}". Use an age like 12h, 7d or 2w, or a date`,
    );
  }
  const folder = agents[opts.from].folder();
  if (!existsSync(folder)) {
    throw invalidTrajectorySource(`No ${opts.from} sessions in ${folder}`);
  }
  return findSources([folder], agents, { from: opts.from, sinceMs });
};

/** Sessions by the directory the agent ran in. */
const describeRepos = (plans: Plan[]): string => {
  const counts = new Map<string, number>();
  for (const { session } of plans) {
    const cwd = session?.cwd ?? "unknown directory";
    counts.set(cwd, (counts.get(cwd) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([cwd, count]) => `  ${cwd} (${countOf(count, "session")})`)
    .join("\n");
};

const describeProject = async (opts: GlobalOpts): Promise<string> => {
  const { projectId } = await resolveAuth(opts);
  const client = await buildLaminarClient(opts);
  try {
    const projects = await client.cli.listProjects();
    const project = projects.find((p) => p.id === projectId);
    return project
      ? `${project.workspaceName} / ${project.name} (${projectId})`
      : projectId;
  } catch {
    // Only the name is missing.
    return projectId;
  }
};

/** An agent's folder has every repo the user worked in, personal ones too. */
const confirm = async (
  plans: Plan[],
  opts: TrajectoryPushOpts,
): Promise<boolean> => {
  const turns = plans.reduce(
    (sum, { session }) => sum + (session?.turns.length ?? 0),
    0,
  );
  const summary =
    `${countOf(plans.length, "session")} with ${countOf(turns, "turn")} ` +
    `since ${opts.since ?? `${DEFAULT_SINCE} ago`}, from:\n` +
    `${describeRepos(plans)}\nto project ${await describeProject(opts)}, ` +
    "with prompts, system prompts, tool calls and their results";
  if (!process.stdin.isTTY) {
    throw confirmationRequired(
      `This would push ${summary}\nPass --yes to push them, or name the ` +
        "sessions' files instead",
    );
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await prompt.question(`Push ${summary}? [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
};

const canRetry = (error: unknown): boolean =>
  !(error instanceof LaminarApiError) ||
  error.status >= 500 ||
  error.status === 429;

const upload = async (
  trajectories: unknown[],
  opts: GlobalOpts,
): Promise<TrajectoryUploadResult[]> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // The login's token is short-lived, and this renews it when needed.
      const client: LaminarClient = await buildLaminarClient(opts);
      return await client.trajectories.upload(trajectories);
    } catch (error) {
      if (attempt === ATTEMPTS || !canRetry(error)) {
        throw error;
      }
      await sleep(RETRY_MS * attempt);
    }
  }
};

interface Item {
  source: Source;
  trajectory: unknown;
  bytes: number;
}

/** Sends the trajectories in batches, one session in memory at a time. */
const push = async (
  plans: Plan[],
  agents: Agents,
  opts: GlobalOpts,
): Promise<Outcome[]> => {
  const outcomes: Outcome[] = [];
  let batch: Item[] = [];
  let done = 0;
  /** Why the server takes no more of them, e.g. a data limit. */
  let refusal: string | undefined;

  const fail = ({ file, format }: Source, error: string): void => {
    outcomes.push({ path: file.path, format, status: "failed", error });
  };
  const send = async (): Promise<void> => {
    const items = batch;
    batch = [];
    if (items.length === 0) {
      return;
    }
    done += items.length;
    if (refusal !== undefined) {
      for (const { source } of items) {
        fail(source, refusal);
      }
      return;
    }
    try {
      const results = await upload(
        items.map(({ trajectory }) => trajectory),
        opts,
      );
      for (const { index, ...result } of results) {
        const { file, format } = items[index].source;
        outcomes.push({ path: file.path, format, ...result });
      }
    } catch (error) {
      if (error instanceof LaminarApiError && !canRetry(error)) {
        // Another size may do; anything else holds for the rest as well.
        refusal = error.status === 413 ? undefined : errorMessage(error);
        if (refusal !== undefined && outcomes.length === 0) {
          // Nothing got anywhere, e.g. the user has no access to the project.
          throw error;
        }
      }
      for (const { source } of items) {
        fail(source, errorMessage(error));
      }
    }
    if (done < plans.length) {
      logger.info(`Sent ${done} of ${plans.length}`);
    }
  };

  for (const { source } of plans) {
    let trajectory: unknown;
    try {
      const session = convert(source, agents);
      trajectory = session ? session.trajectory : readText(source.file.path);
    } catch (error) {
      done += 1;
      fail(source, errorMessage(error));
      continue;
    }
    const bytes = Buffer.byteLength(JSON.stringify(trajectory));
    if (bytes > MAX_TRAJECTORY_BYTES) {
      done += 1;
      const size = Math.ceil(bytes / 1024 / 1024);
      fail(source, `Too large to upload: ${size} MB, the limit is 24 MB`);
      continue;
    }
    const batched = batch.reduce((sum, item) => sum + item.bytes, 0);
    if (batched + bytes > MAX_BATCH_BYTES) {
      await send();
    }
    batch.push({ source, trajectory, bytes });
  }
  await send();
  return outcomes;
};

/** What a dry run reports for a file. */
const readyOutcomes = ({ source, session }: Plan): Outcome[] => {
  const { format } = source;
  const { path } = source.file;
  return session
    ? session.turns.map((turn) => ({
        path,
        format,
        trajectoryId: session.sessionId,
        turnId: turn.id,
        status: "ready",
      }))
    : [{ path, format, status: "ready" }];
};

/** What a file holds that can't be pushed, or not yet. */
const leftOut = ({ source, session, error }: Plan): Outcome[] => {
  const { format } = source;
  const { path } = source.file;
  if (error) {
    return [{ path, format, status: "failed", error }];
  }
  return session?.unfinishedTurn
    ? [
        {
          path,
          format,
          trajectoryId: session.sessionId,
          status: "unfinished",
        },
      ]
    : [];
};

const LABELS: Record<Status, string> = {
  ready: "to push",
  imported: "imported",
  already_present: "already present",
  unfinished: "unfinished",
  in_progress: "in progress",
  invalid: "invalid",
  failed: "failed",
};
const FAILURES: Status[] = ["failed", "invalid", "in_progress"];

const summarize = (outcomes: Outcome[]): string =>
  (Object.keys(LABELS) as Status[])
    .map((status) => ({
      status,
      count: outcomes.filter((outcome) => outcome.status === status).length,
    }))
    .filter(({ count }) => count > 0)
    .map(({ status, count }) => `${count} ${LABELS[status]}`)
    .join(", ");

const printOutcomes = (outcomes: Outcome[], plans: Plan[]): void => {
  const rows = plans.flatMap(({ source, session }) => {
    const own = outcomes.filter(({ path }) => path === source.file.path);
    const name = session?.sessionId ?? basename(source.file.path);
    const where = session?.cwd ? basename(session.cwd) : "";
    return own.length > 0 ? [[name, source.format, where, summarize(own)]] : [];
  });
  if (rows.length > 0) {
    printData(
      renderTable(["Trajectory", "Format", "Directory", "Traces"], rows),
    );
  }
  for (const { path, turnId, status, error } of outcomes) {
    if (FAILURES.includes(status)) {
      const turn = turnId ? ` (turn ${turnId})` : "";
      const reason =
        status === "in_progress"
          ? "another upload is storing it. Push again to check"
          : error;
      emitErr(`${path}${turn}: ${reason}\n`);
    }
  }
};

/** `lmnr-cli trajectory push [paths...]` */
export const handleTrajectoryPush = async (
  paths: string[],
  opts: TrajectoryPushOpts,
): Promise<void> => {
  const isAgentFolder = paths.length === 0;
  const agents = openAgents();
  const { sources, unrecognized } = readSources(paths, agents, opts);
  const plans = sources.map((source) => planOf(source, agents));
  const ready = plans.filter(isReady);

  let sent: Outcome[] = [];
  if (opts.dryRun) {
    sent = ready.flatMap(readyOutcomes);
  } else if (ready.length > 0) {
    if (isAgentFolder && !opts.yes && !(await confirm(ready, opts))) {
      logger.info("Nothing was pushed");
      return;
    }
    sent = await push(ready, agents, opts);
  }
  const outcomes = [...sent, ...plans.flatMap(leftOut)];
  const failures = outcomes.filter(({ status }) => FAILURES.includes(status));

  if (opts.json) {
    outputJson({
      dryRun: opts.dryRun === true,
      trajectories: outcomes,
      unrecognizedFiles: unrecognized,
    });
    // Not thrown: the results above are this command's only JSON.
    process.exitCode =
      failures.length > 0 ? trajectoriesFailed("").exitCode : 0;
    return;
  }
  printOutcomes(outcomes, plans);
  if (unrecognized > 0 && !isAgentFolder) {
    logger.info(`Skipped ${countOf(unrecognized, "other file")}`);
  }
  if (outcomes.length === 0) {
    logger.info("No trajectories to push");
    return;
  }
  if (outcomes.some(({ status }) => status === "unfinished")) {
    logger.info(
      "Turns an agent may still be on were left out. Push again once they end",
    );
  }
  if (failures.length > 0) {
    throw trajectoriesFailed(
      `${failures.length} of ${countOf(outcomes.length, "trace")} not stored`,
    );
  }
  logger.info(`${opts.dryRun ? "Dry run" : "Done"}: ${summarize(outcomes)}`);
};
