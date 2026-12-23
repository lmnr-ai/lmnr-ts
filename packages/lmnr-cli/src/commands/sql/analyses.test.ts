import type { LaminarClient } from "@lmnr-ai/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handleSqlAnalysesCancel,
  handleSqlAnalysesGet,
  handleSqlAnalysesList,
} from "./analyses";

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("../../utils/logger", () => ({ initializeLogger: () => mockLogger }));

const analyses = {
  list: vi.fn(),
  get: vi.fn(),
  cancel: vi.fn(),
};
const stubClient = { sql: { analyses } } as unknown as LaminarClient;

const baseOpts = { projectId: "fake-project" };

const analysis = {
  id: "00000000-0000-0000-0000-000000000003",
  projectId: "fake-project",
  query: "SELECT id,\n  signal('Is the user frustrated?', 'bool')\nFROM traces",
  status: "running",
  totalRuns: 40,
  doneRuns: 12,
  failedRuns: 1,
  unanswerableRuns: 2,
  deadline: "2026-12-23T00:00:00Z",
  createdAt: "2026-12-22T00:00:00Z",
  updatedAt: "2026-12-22T00:00:01Z",
  finishedAt: null,
};

let logSpy: ReturnType<typeof vi.spyOn>;

const stderr = (): string =>
  mockLogger.info.mock.calls.map((c) => c[0]).join("\n");

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {
    /* empty */
  });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sql analyses", () => {
  it("list --json prints the array", async () => {
    analyses.list.mockResolvedValue([analysis]);

    await handleSqlAnalysesList(stubClient, { ...baseOpts, json: true });

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify([analysis]));
  });

  it("list renders a table with the progress counts", async () => {
    analyses.list.mockResolvedValue([analysis]);
    // Wide enough that the table doesn't truncate cells.
    const original = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", {
      value: 200,
      configurable: true,
    });
    try {
      await handleSqlAnalysesList(stubClient, baseOpts);
    } finally {
      if (original) {
        Object.defineProperty(process.stdout, "columns", original);
      } else {
        delete (process.stdout as { columns?: number }).columns;
      }
    }

    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI
    const out = stderr().replace(/\x1b\[[0-9;]*m/g, "");
    expect(out).toMatch(/ID\s+Status\s+Done\s+Failed\s+Unanswerable/);
    expect(out).toMatch(
      new RegExp(`${analysis.id}\\s+running\\s+12/40\\s+1\\s+2\\s`),
    );
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("list says so when there are none", async () => {
    analyses.list.mockResolvedValue([]);

    await handleSqlAnalysesList(stubClient, baseOpts);

    expect(stderr()).toContain("No signal analyses yet");
  });

  it("get prints the analysis", async () => {
    analyses.get.mockResolvedValue(analysis);

    await handleSqlAnalysesGet(stubClient, analysis.id, baseOpts);

    expect(analyses.get).toHaveBeenCalledWith(analysis.id);
    const out = stderr();
    expect(out).toContain(`Signal analysis ${analysis.id}`);
    expect(out).toMatch(/status:\s+running/);
    expect(out).toMatch(/runs done:\s+12\/40/);
    expect(out).toMatch(/finished:\s+-/);
  });

  it("get --json prints the object", async () => {
    analyses.get.mockResolvedValue(analysis);

    await handleSqlAnalysesGet(stubClient, analysis.id, {
      ...baseOpts,
      json: true,
    });

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(analysis));
  });

  it("cancel prints the cancelled analysis", async () => {
    const cancelled = { ...analysis, status: "cancelled" };
    analyses.cancel.mockResolvedValue(cancelled);

    await handleSqlAnalysesCancel(stubClient, analysis.id, {
      ...baseOpts,
      json: true,
    });

    expect(analyses.cancel).toHaveBeenCalledWith(analysis.id);
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(cancelled));
  });

  it("propagates API errors to the wrapper", async () => {
    analyses.get.mockRejectedValue(new Error("404 Analysis not found"));

    await expect(
      handleSqlAnalysesGet(stubClient, "nope", baseOpts),
    ).rejects.toThrow("404 Analysis not found");
  });
});
