import {
  closeSync,
  type Dirent,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";

/** Enough to tell a file's format. */
const HEAD_BYTES = 512 * 1024;
const LINE_CHUNK_BYTES = 64 * 1024;
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git"]);

const isCompressed = (path: string): boolean => path.endsWith(".zst");

const decompress = (path: string): Buffer => {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error(`Reading ${path} needs Node.js 22.15 or later`);
  }
  return zlib.zstdDecompressSync(readFileSync(path));
};

/** A file's text, decompressed when its name ends in `.zst`. */
export const readText = (path: string): string =>
  (isCompressed(path) ? decompress(path) : readFileSync(path)).toString(
    "utf-8",
  );

/** The start of a file, for `detectFormat`. */
export const readHead = (path: string): string => {
  if (isCompressed(path)) {
    return readText(path).slice(0, HEAD_BYTES);
  }
  const file = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(HEAD_BYTES);
    const length = readSync(file, chunk, 0, chunk.length, null);
    return chunk.subarray(0, length).toString("utf-8");
  } finally {
    closeSync(file);
  }
};

export const readFirstLine = (path: string): string => {
  if (isCompressed(path)) {
    return readText(path).split("\n", 1)[0];
  }
  const file = openSync(path, "r");
  try {
    const chunk = Buffer.alloc(LINE_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    while (true) {
      const length = readSync(file, chunk, 0, chunk.length, null);
      const newline = chunk.subarray(0, length).indexOf("\n");
      const end = newline >= 0 ? newline : length;
      chunks.push(Buffer.from(chunk.subarray(0, end)));
      if (length === 0 || newline >= 0) {
        return Buffer.concat(chunks).toString("utf-8");
      }
    }
  } finally {
    closeSync(file);
  }
};

/** The files under a directory whose names end in one of `suffixes`. */
export function* filesIn(
  directory: string,
  suffixes: string[],
): Generator<string> {
  const entries = readdirSync(directory, { withFileTypes: true }).sort(
    (a: Dirent, b: Dirent) => (a.name < b.name ? -1 : 1),
  );
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        yield* filesIn(path, suffixes);
      }
    } else if (
      entry.isFile() &&
      suffixes.some((suffix) => entry.name.endsWith(suffix))
    ) {
      yield path;
    }
  }
}
