import { readFileSync } from "node:fs";
import path from "node:path";

import Ajv2020 from "ajv/dist/2020";
import { expect } from "vitest";

import type { ConvertedSession, Step, Trajectory } from "../src/types";

export const PRODUCER = { name: "test", version: "1.0.0" };

const SCHEMA = JSON.parse(
  readFileSync(
    path.join(__dirname, "../../../spec/lmnr-atif/lmnr-atif.schema.json"),
    "utf8",
  ),
);
export const SPEC_ID: string = SCHEMA.$id;
const validate = new Ajv2020({ strict: false }).compile(SCHEMA);

/** The trajectory of a session that has one, checked against the spec. */
export const trajectoryOf = ({ trajectory }: ConvertedSession): Trajectory => {
  expect(trajectory).not.toBeNull();
  validate(trajectory);
  expect(validate.errors ?? []).toEqual([]);
  return trajectory!;
};

export const jsonl = (rows: unknown[]): string =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** `10:00:<seconds>` of the day every test runs on. */
export const at = (seconds: number): string =>
  new Date(Date.UTC(2026, 11, 29, 10, 0, 0) + seconds * 1000).toISOString();

export const agentSteps = (trajectory: Trajectory): Step[] =>
  trajectory.steps.filter((step) => step.source === "agent");

export const turnIds = (trajectory: Trajectory): (string | undefined)[] =>
  trajectory.steps
    .map((step) => step.extra?.lmnr?.turn_id)
    .filter((id) => id !== undefined);

/** Seconds since 10:00 of a written time. */
export const seconds = (time: string | undefined): number =>
  (Date.parse(time!) - Date.UTC(2026, 11, 29, 10, 0, 0)) / 1000;
