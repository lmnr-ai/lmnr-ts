import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";

import {
  LaminarApiError,
  type LaminarClient,
  type SignalRunTrajectory,
} from "@lmnr-ai/client";
import { errorMessage } from "@lmnr-ai/types";

import { buildLaminarClient } from "../../auth/client";
import type { GlobalOpts } from "../../auth/with-client";
import {
  invalidSignalRunInput,
  signalRunInterrupted,
  signalRunsFailed,
} from "../../errors";
import { emitData, emitErr } from "../../utils/output";
import { loadSignals } from "./signals-file";

type SignalRunOpts = GlobalOpts & {
  /** A signals file, see `loadSignals`. */
  signals: string;
};

/** Human-facing lines go to stderr, so stdout stays one result line per run. */
const say = (line: string): void => emitErr(`${line}\n`);

const formatDuration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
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
/** The server's limit on trajectories × signals in one request. */
const MAX_RUNS_PER_REQUEST = 10_000;

const JSON_LINES_EXTS = [".jsonl", ".ndjson"];
const ATIF_EXTS = [".json", ...JSON_LINES_EXTS];

/** An ATIF file to run, and its size, which decides which request it goes in. */
export interface TrajectoryFile {
  id: string;
  path: string;
  bytes: number;
}

const EVENT_STREAM_HINT =
  "convert ATIF event streams with `atif convert <file> --to atif@2.0`";

type AtifContent =
  | { kind: "trajectory"; trajectory: unknown }
  | { kind: "events" | "other" };

/**
 * Reads an ATIF file: a v1 document, or the records of a v2 one. The two are told
 * apart by the first line, not by the file name, as the v2 spec asks. Anything else
 * is a run folder's other JSON (`config.json`, a log): v1 requires `steps`, and v2
 * starts with a `meta` record that says whether the file holds trajectories.
 */
const readAtif = async (path: string): Promise<AtifContent> => {
  const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "").trim();
  const lines = text.split("\n");
  const first = asRecord(tryParse(lines[0]));
  if (
    (first?.type === "meta" || first?.type === "event") &&
    first.steps === undefined
  ) {
    const meta = asRecord(first.meta);
    if (first.type === "event" || meta?.document_type === "events") {
      return { kind: "events" };
    }
    if (!String(meta?.schema_version).startsWith("ATIF-v")) {
      return { kind: "other" };
    }
    const records = lines.flatMap((line, index) =>
      line.trim() ? [parseJson(line, `${path}, line ${index + 1},`)] : [],
    );
    return { kind: "trajectory", trajectory: records };
  }
  // A log's lines are not ours to judge, so only a .json file must be valid JSON.
  const document = JSON_LINES_EXTS.includes(extname(path))
    ? tryParse(text)
    : parseJson(text, path);
  return Array.isArray(asRecord(document)?.steps)
    ? { kind: "trajectory", trajectory: document }
    : { kind: "other" };
};

const tryParse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The trajectories to run: an ATIF file, or a folder searched for them at any
 * depth, following symlinks. A file's id is its path from the folder without the
 * extension (`runs/run-1.json` is `runs/run-1`), kept only when two files would
 * share an id; a single file's id is its name. Dot-folders and `node_modules` are
 * skipped, and so are a folder's files that hold no trajectory, which `skipped` and
 * `eventStreams` list. Every file is parsed once here, so bad JSON stops the run
 * before anything is sent.
 */
export const listTrajectories = async (
  path: string,
): Promise<{
  trajectories: TrajectoryFile[];
  skipped: string[];
  eventStreams: string[];
}> => {
  const info = await stat(path).catch(() => {
    throw invalidSignalRunInput(`${path} does not exist`);
  });
  const files = info.isDirectory()
    ? (await findAtifFiles(path)).sort()
    : ATIF_EXTS.includes(extname(path))
      ? [path]
      : [];
  if (files.length === 0) {
    throw invalidSignalRunInput(
      `${path}: expected an ATIF file (${ATIF_EXTS.join(", ")}), or a folder with ATIF files`,
    );
  }
  const root = info.isDirectory() ? path : dirname(path);
  const nameOf = (file: string) => relative(root, file).split(sep).join("/");
  const idOf = (file: string) => nameOf(file).slice(0, -extname(file).length);
  const listed: Array<{ path: string; bytes: number }> = [];
  const skipped: string[] = [];
  const eventStreams: string[] = [];
  for (const file of files) {
    const { kind } = await readAtif(file);
    if (kind === "trajectory") {
      listed.push({ path: file, bytes: (await stat(file)).size });
    } else {
      (kind === "events" ? eventStreams : skipped).push(file);
    }
  }
  if (listed.length === 0) {
    const what = info.isDirectory()
      ? "none of its files is an ATIF trajectory"
      : "not an ATIF trajectory";
    const why =
      eventStreams.length > 0
        ? EVENT_STREAM_HINT
        : 'expected a "steps" list (v1) or a first line with "type": "meta" (v2)';
    throw invalidSignalRunInput(`${path}: ${what}; ${why}`);
  }
  const uses = new Map<string, number>();
  for (const file of listed) {
    uses.set(idOf(file.path), (uses.get(idOf(file.path)) ?? 0) + 1);
  }
  const trajectories = listed.map((file) => ({
    ...file,
    id: uses.get(idOf(file.path)) === 1 ? idOf(file.path) : nameOf(file.path),
  }));
  return { trajectories, skipped, eventStreams };
};

/** `ancestors` holds the real paths of the folders above, so only a symlink loop stops the walk. */
const findAtifFiles = async (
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
        return skip ? [] : findAtifFiles(full, above);
      }
      return target.isFile() && ATIF_EXTS.includes(extname(entry.name))
        ? [full]
        : [];
    }),
  );
  return nested.flat();
};

/**
 * Splits the files into requests of at most `budget` bytes and `maxFiles` files, in
 * order. A file larger than the budget goes alone, and the server decides whether it
 * fits its limit.
 */
export const packRequests = (
  files: TrajectoryFile[],
  budget: number,
  maxFiles = Number.POSITIVE_INFINITY,
): TrajectoryFile[][] => {
  const requests: TrajectoryFile[][] = [];
  let current: TrajectoryFile[] = [];
  let size = 0;
  for (const file of files) {
    const full = size + file.bytes > budget || current.length >= maxFiles;
    if (current.length > 0 && full) {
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
    files.map(async ({ id, path }) => {
      const atif = await readAtif(path);
      if (atif.kind !== "trajectory") throw new Error(`${path} has changed`);
      return { id, trajectory: atif.trajectory };
    }),
  );

/**
 * Whether the next request would be refused too: the input, the login, the plan or
 * the server's setup is wrong. The server's own 503 has a JSON body, unlike a
 * proxy's, which passes.
 */
export const isRefusal = (error: unknown): error is LaminarApiError =>
  error instanceof LaminarApiError &&
  ([400, 401, 403, 404].includes(error.status) ||
    (error.status === 503 && error.body !== undefined));

/** `files` are the refused request's, which the server's details name by index. */
const refusalError = (
  error: LaminarApiError,
  files: TrajectoryFile[],
): Error => {
  if (error.status === 404) {
    return new Error(
      "This Laminar server doesn't have the Signals API. Update the server to use `signal run`",
    );
  }
  if (error.status !== 400) return error;
  const { details } = (error.body ?? {}) as { details?: unknown };
  const lines = (Array.isArray(details) ? details : []).map((detail) =>
    String(detail).replace(
      /^trajectories\[(\d+)\]/,
      (whole, index) => files[Number(index)]?.path ?? whole,
    ),
  );
  return invalidSignalRunInput(
    [error.message, ...lines.map((line) => `  ${line}`)].join("\n"),
  );
};

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

const firstOf = (files: string[]): string =>
  files.slice(0, 3).join(", ") +
  (files.length > 3 ? ` and ${files.length - 3} more` : "");

export const handleSignalRun = async (
  client: LaminarClient,
  input: string,
  opts: SignalRunOpts,
): Promise<void> => {
  const signals = await loadSignals(opts.signals).catch((error) => {
    throw invalidSignalRunInput(errorMessage(error));
  });
  const {
    trajectories: files,
    skipped,
    eventStreams,
  } = await listTrajectories(input);
  if (skipped.length > 0) {
    say(
      `Skipped ${plural(skipped.length, "file")} without an ATIF trajectory: ${firstOf(skipped)}`,
    );
  }
  if (eventStreams.length > 0) {
    say(
      `Skipped ${plural(eventStreams.length, "ATIF event stream")}: ${firstOf(eventStreams)}; ${EVENT_STREAM_HINT}`,
    );
  }
  await client.signals.checkRun().catch((error) => {
    // A server can have the Signals API without the check: `run` tells then.
    if (!isRefusal(error) || error.status === 404) return;
    throw refusalError(error, []);
  });
  const budget = MAX_REQUEST_BYTES - Buffer.byteLength(JSON.stringify(signals));
  const requests = packRequests(
    files,
    budget,
    Math.floor(MAX_RUNS_PER_REQUEST / signals.length),
  );
  const total = files.length * signals.length;
  const progress = process.stderr.isTTY && !opts.json;
  say(
    `Running ${plural(signals.length, "signal")} on ` +
      `${plural(files.length, "trajectory", "trajectories")} ` +
      `(${plural(total, "run")}) in ${plural(requests.length, "request")}`,
  );

  // Ctrl-C and a 400 both close every open request; the server stops the runs not
  // yet finished. Another refusal only stops new requests: those already open were
  // accepted, and keep their answers.
  const abort = new AbortController();
  const onInterrupt = () => abort.abort();
  process.once("SIGINT", onInterrupt);
  const freshClient = clientPerRequest(opts);
  const startedAt = Date.now();
  let done = 0;
  let failed = 0;
  let foundNothing = 0;
  let refused: Error | undefined;
  let lostRequests = 0;

  const send = async (
    batch: TrajectoryFile[],
    index: number,
  ): Promise<void> => {
    try {
      const trajectories = await readTrajectories(batch);
      const requestClient = await freshClient();
      for await (const line of requestClient.signals.run({
        signals,
        trajectories,
        signal: abort.signal,
      })) {
        done += 1;
        if ("error" in line) failed += 1;
        else if (line.result === null) foundNothing += 1;
        emitData(`${JSON.stringify(line)}\n`);
        if (progress) {
          emitErr(
            `\r\x1b[2K${done}/${total} done, ${failed} failed   ${formatDuration(Date.now() - startedAt)}`,
          );
        }
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (isRefusal(error)) {
        refused ??= refusalError(error, batch);
        if (error.status === 400) abort.abort();
        return;
      }
      lostRequests += 1;
      say(
        `\nRequest ${index + 1} of ${requests.length} (${plural(batch.length, "trajectory", "trajectories")}) failed: ${errorMessage(error)}`,
      );
    }
  };

  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < requests.length && !abort.signal.aborted && !refused) {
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
  if (refused && done === 0) throw refused;
  const nothing = foundNothing > 0 ? ` (${foundNothing} found nothing)` : "";
  say(
    `${done} of ${total} runs in ${formatDuration(Date.now() - startedAt)}: ` +
      `${done - failed} answered${nothing}, ${failed} failed`,
  );
  if (refused) throw refused;
  if (abort.signal.aborted) {
    throw signalRunInterrupted(
      "Stopped; the runs not yet finished were cancelled",
    );
  }
  if (done < total) {
    const lost =
      lostRequests > 0 ? `; ${plural(lostRequests, "request")} failed` : "";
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
