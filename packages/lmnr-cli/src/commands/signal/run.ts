import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";

import {
  type InlineSignal,
  InvalidSignalRunError,
  type LaminarClient,
  type SignalRunTrajectory,
} from "@lmnr-ai/client";
import { errorMessage } from "@lmnr-ai/types";
import { parse as parseYaml } from "yaml";

import { buildLaminarClient } from "../../auth/client";
import type { GlobalOpts } from "../../auth/with-client";
import {
  invalidSignalRunInput,
  signalRunInterrupted,
  signalRunsFailed,
} from "../../errors";
import { emitData, emitErr } from "../../utils/output";

type SignalRunOpts = GlobalOpts & {
  signals: string;
};

/** Human-facing lines go to stderr, so stdout stays one result line per run. */
const say = (line: string): void => emitErr(`${line}\n`);

const formatDuration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/**
 * Reads the signals file: YAML or JSON, either a list or `{signals: [...]}`.
 * Only the shape is checked here; the server validates each signal and its 400
 * names the one that is wrong.
 */
export const loadSignals = async (path: string): Promise<InlineSignal[]> => {
  let parsed: unknown;
  try {
    parsed = parseYaml(await readFile(path, "utf8"));
  } catch (error) {
    throw invalidSignalRunInput(
      `Could not read signals from ${path}: ${errorMessage(error)}`,
    );
  }
  const list =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { signals?: unknown }).signals
      : parsed;
  if (!Array.isArray(list) || list.length === 0) {
    throw invalidSignalRunInput(
      `${path} must hold a non-empty list of signals, or {signals: [...]}`,
    );
  }
  return list as InlineSignal[];
};

const parseJson = (text: string, where: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw invalidSignalRunInput(
      `${where} is not valid JSON: ${errorMessage(error)}`,
    );
  }
};

/** One request body stays under this, below the server's default 5 MiB payload limit. */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** Requests open at once. Each stays open until its own runs finish. */
const REQUESTS_IN_FLIGHT = 4;

const JSON_EXT = ".json";

/** An ATIF file to run, and its size, which decides which request it goes in. */
export interface TrajectoryFile {
  id: string;
  path: string;
  bytes: number;
}

/** ATIF requires `steps`; a run folder's other JSON (`config.json`, `result.json`) has none. */
const isTrajectory = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  Array.isArray((value as { steps?: unknown }).steps);

/**
 * The trajectories to run: an ATIF `.json` file, or a folder searched for them at
 * any depth, following symlinks. A file's id is its path from the folder without
 * `.json` (`runs/run-1.json` is `runs/run-1`), so ids are unique;
 * a single file's id is its name. Dot-folders and `node_modules` are skipped, and so
 * is a folder's JSON that is not a trajectory, which `skipped` lists.
 * Every file is parsed once here, so bad JSON stops the run before anything is sent.
 */
export const listTrajectories = async (
  path: string,
): Promise<{ trajectories: TrajectoryFile[]; skipped: string[] }> => {
  const info = await stat(path).catch(() => {
    throw invalidSignalRunInput(`${path} does not exist`);
  });
  const files = info.isDirectory()
    ? (await findJsonFiles(path)).sort()
    : extname(path) === JSON_EXT
      ? [path]
      : [];
  if (files.length === 0) {
    throw invalidSignalRunInput(
      `${path}: expected an ATIF .json file, or a folder with ATIF .json files`,
    );
  }
  const listed: TrajectoryFile[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (!isTrajectory(parseJson(text, file))) {
      if (!info.isDirectory()) {
        throw invalidSignalRunInput(
          `${file} is not an ATIF trajectory: it has no "steps" list`,
        );
      }
      skipped.push(file);
      continue;
    }
    listed.push({
      id: info.isDirectory()
        ? relative(path, file).slice(0, -JSON_EXT.length).split(sep).join("/")
        : basename(file, JSON_EXT),
      path: file,
      bytes: Buffer.byteLength(text),
    });
  }
  if (listed.length === 0) {
    throw invalidSignalRunInput(
      `${path}: none of its .json files is an ATIF trajectory (with a "steps" list)`,
    );
  }
  return { trajectories: listed, skipped };
};

/** `ancestors` holds the real paths of the folders above, so only a symlink loop stops the walk. */
const findJsonFiles = async (
  dir: string,
  ancestors: ReadonlySet<string> = new Set(),
): Promise<string[]> => {
  const real = await realpath(dir);
  if (ancestors.has(real)) return [];
  const above = new Set(ancestors).add(real);
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(dir, entry.name);
      const target = entry.isSymbolicLink()
        ? await stat(full).catch((error) => {
            throw invalidSignalRunInput(
              `${full} is a link that can't be followed: ${errorMessage(error)}`,
            );
          })
        : entry;
      if (target.isDirectory()) {
        const skip =
          entry.name.startsWith(".") || entry.name === "node_modules";
        return skip ? [] : findJsonFiles(full, above);
      }
      return target.isFile() && extname(entry.name) === JSON_EXT ? [full] : [];
    }),
  );
  return nested.flat();
};

/**
 * Splits the files into requests of at most `budget` bytes, in order. A file larger
 * than the budget goes alone, and the server decides whether it fits its limit.
 */
export const packRequests = (
  files: TrajectoryFile[],
  budget: number,
): TrajectoryFile[][] => {
  const requests: TrajectoryFile[][] = [];
  let current: TrajectoryFile[] = [];
  let size = 0;
  for (const file of files) {
    if (current.length > 0 && size + file.bytes > budget) {
      requests.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += file.bytes;
  }
  if (current.length > 0) requests.push(current);
  return requests;
};

/**
 * The access token lasts 15 minutes and a run can take hours, so each request gets a
 * client built just before it is sent, which re-mints the token when it is near expiry.
 * Builds take turns, so the lanes don't all re-mint at once.
 */
const clientPerRequest = (
  opts: SignalRunOpts,
): (() => Promise<LaminarClient>) => {
  let previous: Promise<unknown> = Promise.resolve();
  return () => {
    const next = previous.then(() =>
      buildLaminarClient({
        projectId: opts.projectId,
        baseUrl: opts.baseUrl,
        port: opts.port,
      }),
    );
    previous = next.catch(() => undefined);
    return next;
  };
};

const readTrajectories = (
  files: TrajectoryFile[],
): Promise<SignalRunTrajectory[]> =>
  Promise.all(
    files.map(async (file) => ({
      id: file.id,
      trajectory: JSON.parse(await readFile(file.path, "utf8")) as unknown,
    })),
  );

export const handleSignalRun = async (
  _client: LaminarClient,
  input: string,
  opts: SignalRunOpts,
): Promise<void> => {
  const signals = await loadSignals(opts.signals);
  const { trajectories: files, skipped } = await listTrajectories(input);
  if (skipped.length > 0) {
    const shown = skipped.slice(0, 3).join(", ");
    const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : "";
    say(
      `Skipped ${skipped.length} .json file${skipped.length === 1 ? "" : "s"} ` +
        `without a "steps" list: ${shown}${more}`,
    );
  }
  const budget = MAX_REQUEST_BYTES - Buffer.byteLength(JSON.stringify(signals));
  const requests = packRequests(files, budget);
  const total = files.length * signals.length;
  const progress = process.stderr.isTTY && !opts.json;
  say(
    `Running ${signals.length} signals on ${files.length} trajectories ` +
      `(${total} runs) in ${requests.length} request${requests.length === 1 ? "" : "s"}`,
  );

  // Ctrl-C and a refused request both close every open request; the server stops
  // the runs not yet finished.
  const abort = new AbortController();
  const onInterrupt = () => abort.abort();
  process.once("SIGINT", onInterrupt);
  const freshClient = clientPerRequest(opts);
  const startedAt = Date.now();
  let done = 0;
  let failed = 0;
  let refused: InvalidSignalRunError | undefined;
  let lostRequests = 0;

  const send = async (
    batch: TrajectoryFile[],
    index: number,
  ): Promise<void> => {
    try {
      const trajectories = await readTrajectories(batch);
      const client = await freshClient();
      for await (const line of client.signals.run({
        signals,
        trajectories,
        signal: abort.signal,
      })) {
        done += 1;
        if ("error" in line) failed += 1;
        emitData(`${JSON.stringify(line)}\n`);
        if (progress) {
          emitErr(
            `\r\x1b[2K${done}/${total} done, ${failed} failed   ${formatDuration(Date.now() - startedAt)}`,
          );
        }
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof InvalidSignalRunError) {
        refused ??= error;
        abort.abort();
        return;
      }
      lostRequests += 1;
      say(
        `\nRequest ${index + 1} of ${requests.length} (${batch.length} trajectories) failed: ${errorMessage(error)}`,
      );
    }
  };

  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < requests.length && !abort.signal.aborted) {
      const index = next++;
      await send(requests[index], index);
    }
  };
  try {
    await Promise.all(Array.from({ length: REQUESTS_IN_FLIGHT }, lane));
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    if (progress) emitErr("\n");
    await flushStdout();
  }
  if (refused) {
    throw invalidSignalRunInput(
      [refused.message, ...refused.details.map((d) => `  ${d}`)].join("\n"),
    );
  }
  say(
    `${done} of ${total} runs in ${formatDuration(Date.now() - startedAt)}: ` +
      `${done - failed} answered, ${failed} failed`,
  );
  if (abort.signal.aborted) {
    throw signalRunInterrupted(
      "Stopped; the runs not yet finished were cancelled",
    );
  }
  if (done < total) {
    const lost = lostRequests > 0 ? `; ${lostRequests} requests failed` : "";
    throw signalRunsFailed(
      `Only ${done} of ${total} runs answered${lost}; the rest have no result`,
    );
  }
  if (failed > 0) {
    throw signalRunsFailed(
      `${failed} of ${done} runs ended with an error; see their "error" lines`,
    );
  }
};

/**
 * Waits until every result line is written: the error path ends in
 * `process.exit`, which does not wait for a piped stdout to drain.
 */
const flushStdout = (): Promise<void> =>
  new Promise((resolve) => {
    process.stdout.write("", () => resolve());
  });
