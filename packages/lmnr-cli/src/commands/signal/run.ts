import { createWriteStream, type WriteStream } from "node:fs";
import { access, constants, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import {
  type InlineSignal,
  InvalidSignalRunError,
  type LaminarClient,
  type SignalRunItem,
} from "@lmnr-ai/client";
import { parse as parseYaml } from "yaml";

import type { GlobalOpts } from "../../auth/with-client";
import {
  invalidSignalRunInput,
  signalRunInterrupted,
  signalRunsFailed,
} from "../../errors";
import { emitData, emitErr } from "../../utils/output";

type SignalRunOpts = GlobalOpts & {
  signals: string;
  maxCost?: string;
  out?: string;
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
      `Could not read signals from ${path}: ${(error as Error).message}`,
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
      `${where} is not valid JSON: ${(error as Error).message}`,
    );
  }
};

/**
 * The items to run: a `.jsonl` file with one `{"id", "trajectory"}` object per
 * line, an ATIF `.json` file, or a folder of them. An ATIF file's id is its
 * file name.
 */
export const loadItems = async (path: string): Promise<SignalRunItem[]> => {
  const info = await stat(path).catch(() => {
    throw invalidSignalRunInput(`${path} does not exist`);
  });
  if (info.isFile() && extname(path) === ".jsonl") {
    const lines = (await readFile(path, "utf8")).split("\n");
    const items = lines.flatMap((line, index) =>
      line.trim()
        ? [parseJson(line, `${path}:${index + 1}`) as SignalRunItem]
        : [],
    );
    if (items.length === 0) throw invalidSignalRunInput(`${path} has no items`);
    return items;
  }
  const files = info.isDirectory()
    ? (await readdir(path))
        .filter((name) => extname(name) === ".json")
        .sort()
        .map((name) => join(path, name))
    : extname(path) === ".json"
      ? [path]
      : [];
  if (files.length === 0) {
    throw invalidSignalRunInput(
      `${path}: expected a .jsonl file, an ATIF .json file, or a folder of ATIF .json files`,
    );
  }
  return Promise.all(
    files.map(async (file) => ({
      id: basename(file, ".json"),
      trajectory: parseJson(await readFile(file, "utf8"), file),
    })),
  );
};

const parseMaxCost = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const usd = Number(value);
  if (!(usd > 0)) {
    throw invalidSignalRunInput(
      `--max-cost must be a positive number of USD, got "${value}"`,
    );
  }
  return usd;
};

export const handleSignalRun = async (
  client: LaminarClient,
  input: string,
  opts: SignalRunOpts,
): Promise<void> => {
  const signals = await loadSignals(opts.signals);
  const items = await loadItems(input);
  const maxCostUsd = parseMaxCost(opts.maxCost);
  const total = items.length * signals.length;
  if (opts.out) await checkWritable(opts.out);
  const progress = process.stderr.isTTY && !opts.json;
  say(
    `Running ${signals.length} signals on ${items.length} items (${total} runs)`,
  );

  // Ctrl-C, or a failed write, closes the request, and the server stops the runs not yet
  // finished.
  const abort = new AbortController();
  // Opened at the first line, so a request the server refuses leaves an existing file alone.
  let out: WriteStream | undefined;
  let writeError: Error | undefined;
  const write = (text: string) => {
    if (!opts.out) return emitData(text);
    if (!out) {
      out = createWriteStream(opts.out);
      out.on("error", (error) => {
        writeError ??= error;
        abort.abort();
      });
    }
    out.write(text);
  };
  const onInterrupt = () => abort.abort();
  process.once("SIGINT", onInterrupt);
  const startedAt = Date.now();
  let done = 0;
  let failed = 0;
  try {
    for await (const line of client.signals.run({
      signals,
      items,
      maxCostUsd,
      signal: abort.signal,
    })) {
      done += 1;
      if ("error" in line) failed += 1;
      write(`${JSON.stringify(line)}\n`);
      if (progress) {
        emitErr(
          `\r\x1b[2K${done}/${total} done, ${failed} failed   ${formatDuration(Date.now() - startedAt)}`,
        );
      }
    }
  } catch (error) {
    if (error instanceof InvalidSignalRunError) {
      throw invalidSignalRunInput(
        [error.message, ...error.details.map((d) => `  ${d}`)].join("\n"),
      );
    }
    if (!abort.signal.aborted) throw error;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    if (progress) emitErr("\n");
    await flush(out);
    writeError ??= out?.errored ?? undefined;
  }
  const summary =
    `${done} of ${total} runs in ${formatDuration(Date.now() - startedAt)}: ` +
    `${done - failed} answered, ${failed} failed` +
    (opts.out ? ` → ${opts.out}` : "");
  say(summary);
  if (writeError) {
    throw invalidSignalRunInput(
      `Could not write ${opts.out}: ${writeError.message}; the runs not yet finished were cancelled`,
    );
  }
  if (abort.signal.aborted) {
    throw signalRunInterrupted(
      "Stopped; the runs not yet finished were cancelled",
    );
  }
  if (done < total) {
    throw signalRunsFailed(
      `The response ended after ${done} of ${total} runs; the rest have no result`,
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
const flush = (out: WriteStream | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (!out) {
      process.stdout.write("", () => resolve());
      return;
    }
    // "close" comes after "error", so once it fires a failed write has been seen. `destroyed`
    // is set before the error event, so it can't stand in for it.
    if (out.closed) {
      resolve();
      return;
    }
    out.once("close", () => resolve());
    if (!out.writableEnded) out.end();
  });

/** Fails before the run starts, so a bad --out path costs no signal runs. */
const checkWritable = async (path: string): Promise<void> => {
  const existing = await stat(path).catch(() => undefined);
  try {
    if (existing?.isDirectory()) throw new Error("it is a folder");
    await access(existing ? path : dirname(path), constants.W_OK);
  } catch (error) {
    throw invalidSignalRunInput(
      `Cannot write --out ${path}: ${(error as Error).message}`,
    );
  }
};
