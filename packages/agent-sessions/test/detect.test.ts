import { describe, expect, it } from "vitest";

import { detectFormat } from "../src";
import { SPEC_VERSION } from "../src/builder";
import { jsonl, SPEC_ID } from "./helpers";

const CLAUDE_ROW = {
  type: "user",
  uuid: "u",
  sessionId: "s",
  message: { role: "user", content: 'Read {"schema_version": "ATIF-v1.8"}' },
};

describe("detectFormat", () => {
  it("tells the formats by their content", () => {
    expect(detectFormat('{\n  "schema_version": "ATIF-v1.8",')).toBe("atif");
    const v2 = { type: "meta", meta: { schema_version: "ATIF-v2.0" } };
    expect(detectFormat(jsonl([v2]))).toBe("atif");
    expect(detectFormat(jsonl([{ type: "mode" }, CLAUDE_ROW]))).toBe(
      "claude-code",
    );
    expect(detectFormat(jsonl([{ type: "session_meta", payload: {} }]))).toBe(
      "codex",
    );
  });

  it("knows no other file", () => {
    expect(detectFormat("")).toBeUndefined();
    expect(detectFormat('{"name":"package"}')).toBeUndefined();
    expect(detectFormat(jsonl([{ type: "user" }]))).toBeUndefined();
  });
});

it("follows the spec version in this repository", () => {
  expect(SPEC_ID).toBe(`urn:lmnr-atif:${SPEC_VERSION}`);
});
