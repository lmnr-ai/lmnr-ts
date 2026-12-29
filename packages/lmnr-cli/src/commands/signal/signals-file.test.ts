import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadSignals, pickSignal } from "./signals-file";

const signal = {
  name: "done",
  prompt: "Done?",
  mode: "decision" as const,
  fields: { done: { type: "boolean" as const } },
};

void describe("loadSignals", () => {
  void it("accepts a list or {signals: [...]}, as JSON or YAML", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signals-file-"));
    await writeFile(join(dir, "list.json"), JSON.stringify([signal]));
    await writeFile(
      join(dir, "object.yaml"),
      "signals:\n  - name: done\n    prompt: Done?\n    mode: decision\n" +
        "    fields: { done: { type: boolean } }\n",
    );
    expect(await loadSignals(join(dir, "list.json"))).toEqual([signal]);
    expect(await loadSignals(join(dir, "object.yaml"))).toEqual([signal]);
  });

  void it("refuses a file without signals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signals-file-"));
    await writeFile(join(dir, "empty.yaml"), "signals: []\n");
    await writeFile(join(dir, "names.yaml"), "- done\n");
    await expect(loadSignals(join(dir, "empty.yaml"))).rejects.toThrow(
      "non-empty list",
    );
    await expect(loadSignals(join(dir, "names.yaml"))).rejects.toThrow(
      "must be an object",
    );
    await writeFile(join(dir, "number.yaml"), "- { name: 42, prompt: p }\n");
    await expect(loadSignals(join(dir, "number.yaml"))).rejects.toThrow(
      "in quotes",
    );
  });
});

void describe("pickSignal", () => {
  const other = { ...signal, name: "other" };

  void it("takes the named signal, or the only one", () => {
    expect(pickSignal([signal, other], "other", "f")).toBe(other);
    expect(pickSignal([signal], undefined, "f")).toBe(signal);
  });

  void it("never guesses, and lists the names", () => {
    expect(() => pickSignal([signal, other], undefined, "f")).toThrow(
      '"done", "other"',
    );
    expect(() => pickSignal([signal], "gone", "f")).toThrow(
      'no signal named "gone"',
    );
  });
});
