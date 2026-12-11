import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { handleSignalRun, loadItems, loadSignals } from "./run";

const atif = { steps: [{ step_id: 1, source: "user", message: "hi" }] };

void describe("loadItems", () => {
  void it("reads a .jsonl file and skips blank lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    const file = join(dir, "items.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({ id: "a", trajectory: atif })}\n\n${JSON.stringify({ id: "b", trajectory: atif })}\n`,
    );
    expect((await loadItems(file)).map((item) => item.id)).toEqual(["a", "b"]);
  });

  void it("refuses a .jsonl file with no items", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    const file = join(dir, "empty.jsonl");
    await writeFile(file, "\n\n");
    await expect(loadItems(file)).rejects.toThrow("has no items");
  });

  void it("names each ATIF file in a folder by its file name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(join(dir, "run-2.json"), JSON.stringify(atif));
    await writeFile(join(dir, "run-1.json"), JSON.stringify(atif));
    await writeFile(join(dir, "notes.txt"), "not an item");
    const items = await loadItems(dir);
    expect(items.map((item) => item.id)).toEqual(["run-1", "run-2"]);
    expect(items[0].trajectory).toEqual(atif);
  });
});

void describe("loadSignals", () => {
  void it("accepts a list or {signals: [...]}", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    const signal = { type: "decision", name: "done", prompt: "Done?" };
    await writeFile(join(dir, "list.json"), JSON.stringify([signal]));
    await writeFile(
      join(dir, "object.yaml"),
      "signals:\n  - type: decision\n    name: done\n    prompt: Done?\n",
    );
    expect(await loadSignals(join(dir, "list.json"))).toEqual([signal]);
    expect(await loadSignals(join(dir, "object.yaml"))).toEqual([signal]);
  });
});

void describe("handleSignalRun", () => {
  void it("refuses an --out path it cannot write before sending anything", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(
      join(dir, "signals.json"),
      JSON.stringify([{ type: "llm", name: "x", prompt: "p" }]),
    );
    await writeFile(join(dir, "a.json"), JSON.stringify(atif));
    let sent = false;
    const client = {
      signals: {
        run: () => {
          sent = true;
          return (async function* () {
            // Not reached: the --out check fails first.
          })();
        },
      },
    } as unknown as Parameters<typeof handleSignalRun>[0];
    await expect(
      handleSignalRun(client, join(dir, "a.json"), {
        signals: join(dir, "signals.json"),
        out: join(dir, "missing", "results.jsonl"),
      } as Parameters<typeof handleSignalRun>[2]),
    ).rejects.toThrow("Cannot write --out");
    expect(sent).toBe(false);
  });
});
