import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { LaminarApiError } from "@lmnr-ai/client";
import { describe, expect, it } from "vitest";

import {
  isRefusal,
  listTrajectories,
  packRequests,
  type TrajectoryFile,
} from "./run";

const v2 = (documentType = "trajectories") =>
  [
    {
      type: "meta",
      meta: { schema_version: "ATIF-v2.0", document_type: documentType },
    },
    { type: "trajectory", trajectory_id: "t", trajectory: {} },
    { type: "step", trajectory_id: "t", step: { step_id: 1, source: "user" } },
  ]
    .map((record) => `${JSON.stringify(record)}\n`)
    .join("");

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

  void it("takes ATIF v2 files, told apart by their first line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(join(dir, "v2.atif.jsonl"), v2());
    await writeFile(join(dir, "named-json.json"), `\uFEFF${v2()}`);
    await writeFile(join(dir, "v1.ndjson"), JSON.stringify(atif));
    await writeFile(join(dir, "events.jsonl"), v2("events"));
    await writeFile(join(dir, "bare.jsonl"), '{"type":"event","event":{}}\n');
    await writeFile(join(dir, "log.jsonl"), '{"type":"meta"}\nnot json\n');
    await writeFile(join(dir, "text.jsonl"), "not json");
    const found = await listTrajectories(dir);
    expect(found.trajectories.map((t) => t.id)).toEqual([
      "named-json",
      "v1",
      "v2.atif",
    ]);
    const names = (files: string[]) => files.map((f) => relative(dir, f));
    expect(names(found.eventStreams)).toEqual(["bare.jsonl", "events.jsonl"]);
    expect(names(found.skipped)).toEqual(["log.jsonl", "text.jsonl"]);

    await expect(listTrajectories(join(dir, "events.jsonl"))).rejects.toThrow(
      "atif convert",
    );
    await expect(listTrajectories(join(dir, "text.jsonl"))).rejects.toThrow(
      "not an ATIF trajectory",
    );
    const single = await listTrajectories(join(dir, "v2.atif.jsonl"));
    expect(single.trajectories.map((t) => t.id)).toEqual(["v2.atif"]);
  });

  void it("names the bad line of a v2 file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(join(dir, "cut.jsonl"), `${v2()}{"type":"st`);
    await expect(listTrajectories(dir)).rejects.toThrow(
      "cut.jsonl, line 4, is not valid JSON",
    );
  });

  void it("keeps the extension of files that would share an id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signal-run-"));
    await writeFile(join(dir, "a.json"), JSON.stringify(atif));
    await writeFile(join(dir, "a.jsonl"), v2());
    await writeFile(join(dir, "b.json"), JSON.stringify(atif));
    const { trajectories } = await listTrajectories(dir);
    expect(trajectories.map((t) => t.id)).toEqual(["a.json", "a.jsonl", "b"]);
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
      'expected a "steps" list',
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

  void it("fills each request up to the number of files", () => {
    const files = [file("a", 1), file("b", 1), file("c", 1)];
    expect(packRequests(files, 10, 2).map((r) => r.length)).toEqual([2, 1]);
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

void describe("isRefusal", () => {
  void it("tells what would fail again from what may pass", () => {
    const refused = (status: number, body?: unknown) =>
      isRefusal(new LaminarApiError(status, "no", undefined, body));
    expect([400, 401, 403, 404].map((s) => refused(s))).not.toContain(false);
    expect(refused(503, { error: "unavailable" })).toBe(true);
    expect(refused(503)).toBe(false);
    expect([413, 429, 500, 502].map((s) => refused(s))).not.toContain(true);
    expect(isRefusal(new Error("fetch failed"))).toBe(false);
  });
});
