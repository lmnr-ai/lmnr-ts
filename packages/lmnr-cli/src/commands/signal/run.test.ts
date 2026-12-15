import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  listTrajectories,
  loadSignals,
  packRequests,
  type TrajectoryFile,
} from "./run";

const atif = { steps: [{ step_id: 1, source: "user", message: "hi" }] };

void describe("listTrajectories", () => {
  void it("finds ATIF files at any depth, named by their path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    for (const trial of ["trial-2", "trial-1"]) {
      await mkdir(join(dir, trial, "agent"), { recursive: true });
      await writeFile(
        join(dir, trial, "agent", "trajectory.json"),
        JSON.stringify(atif),
      );
    }
    await mkdir(join(dir, ".cache"));
    await writeFile(join(dir, ".cache", "skip.json"), "{}");
    const { trajectories } = await listTrajectories(dir);
    expect(trajectories.map((t) => t.id)).toEqual([
      "trial-1/agent/trajectory",
      "trial-2/agent/trajectory",
    ]);
  });

  void it("refuses a .jsonl file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    const file = join(dir, "trajectories.jsonl");
    await writeFile(file, `${JSON.stringify({ id: "a", trajectory: atif })}\n`);
    await expect(listTrajectories(file)).rejects.toThrow(
      "expected an ATIF .json file",
    );
  });

  void it("names each ATIF file in a folder by its file name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(join(dir, "run-2.json"), JSON.stringify(atif));
    await writeFile(join(dir, "run-1.json"), JSON.stringify(atif));
    await writeFile(join(dir, "notes.txt"), "not a trajectory");
    const { trajectories } = await listTrajectories(dir);
    expect(trajectories.map((t) => t.id)).toEqual(["run-1", "run-2"]);
    expect(trajectories[0].bytes).toBe(JSON.stringify(atif).length);
  });

  void it("skips a run folder's JSON that is not a trajectory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await mkdir(join(dir, "trial-1", "agent"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ n: 1 }));
    await writeFile(join(dir, "trial-1", "result.json"), "[]");
    await writeFile(
      join(dir, "trial-1", "agent", "trajectory.json"),
      JSON.stringify(atif),
    );
    const { trajectories, skipped } = await listTrajectories(dir);
    expect(trajectories.map((t) => t.id)).toEqual(["trial-1/agent/trajectory"]);
    expect(skipped.map((f) => relative(dir, f)).sort()).toEqual([
      "config.json",
      join("trial-1", "result.json"),
    ]);
    await expect(listTrajectories(join(dir, "config.json"))).rejects.toThrow(
      'has no "steps" list',
    );
  });

  void it("follows symlinked files and folders, stops at a loop, refuses a broken link", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    const elsewhere = await mkdtemp(join(tmpdir(), "signal-run-src-"));
    await writeFile(join(elsewhere, "linked.json"), JSON.stringify(atif));
    await mkdir(join(dir, "runs"));
    await symlink(join(elsewhere, "linked.json"), join(dir, "file.json"));
    await symlink(elsewhere, join(dir, "runs", "folder"));
    await symlink(dir, join(dir, "runs", "loop"));
    await symlink(elsewhere, join(dir, "runs", "again"));
    const { trajectories } = await listTrajectories(dir);
    expect(trajectories.map((t) => t.id)).toEqual([
      "file",
      "runs/again/linked",
      "runs/folder/linked",
    ]);

    await symlink(join(elsewhere, "gone.json"), join(dir, "broken.json"));
    await expect(listTrajectories(dir)).rejects.toThrow("can't be followed");
  });

  void it("refuses a file that is not JSON before sending anything", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(join(dir, "run-1.json"), JSON.stringify(atif));
    await writeFile(join(dir, "run-2.json"), "{ not json");
    await expect(listTrajectories(dir)).rejects.toThrow(
      "run-2.json is not valid JSON",
    );
  });
});

void describe("packRequests", () => {
  const file = (id: string, bytes: number): TrajectoryFile => ({
    id,
    path: `${id}.json`,
    bytes,
  });

  void it("fills each request up to the budget, in order", () => {
    const requests = packRequests(
      [file("a", 4), file("b", 4), file("c", 4), file("d", 1)],
      10,
    );
    expect(requests.map((r) => r.map((f) => f.id))).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  void it("sends a file larger than the budget on its own", () => {
    const requests = packRequests(
      [file("a", 2), file("big", 50), file("c", 2)],
      10,
    );
    expect(requests.map((r) => r.map((f) => f.id))).toEqual([
      ["a"],
      ["big"],
      ["c"],
    ]);
  });
});

void describe("loadSignals", () => {
  void it("accepts a list or {signals: [...]}", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    const signal = {
      name: "done",
      prompt: "Done?",
      mode: "decision",
      fields: [{ name: "done", type: "boolean" }],
    };
    await writeFile(join(dir, "list.json"), JSON.stringify([signal]));
    await writeFile(
      join(dir, "object.yaml"),
      "signals:\n  - name: done\n    prompt: Done?\n    mode: decision\n" +
        "    fields: [{ name: done, type: boolean }]\n",
    );
    expect(await loadSignals(join(dir, "list.json"))).toEqual([signal]);
    expect(await loadSignals(join(dir, "object.yaml"))).toEqual([signal]);
  });
});
