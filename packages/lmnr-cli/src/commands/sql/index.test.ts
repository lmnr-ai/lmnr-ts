import { type LaminarClient, SqlAnalysisRequiredError } from "@lmnr-ai/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CliError } from "../../errors";
import { getCapturedOutput } from "../../utils/command-capture";
import { handleSqlQuery } from "./index";

const mockQuery = vi.fn();

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  isLevelEnabled: vi.fn(() => true),
}));
vi.mock("../../utils/logger", () => ({ initializeLogger: () => mockLogger }));

// handleSqlQuery is now a pure handler: the wrapper resolves the client and
// owns the error envelope. We pass a stub client with the sql surface directly.
const stubClient = { sql: { query: mockQuery } } as unknown as LaminarClient;

const baseOpts = {
  projectId: "fake-project",
  baseUrl: "http://localhost",
  port: 8080,
};

let logSpy: ReturnType<typeof vi.spyOn>;

const stdout = (): string =>
  (logSpy.mock.calls as unknown[][]).map((c) => c[0]).join("\n");

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {
    /* empty */
  });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  mockLogger.isLevelEnabled.mockReturnValue(true);
});

describe("handleSqlQuery", () => {
  // --- --json mode ---

  it("outputs JSON array of rows in json mode", async () => {
    const rows = [
      { id: "1", name: "alice" },
      { id: "2", name: "bob" },
    ];
    mockQuery.mockResolvedValue(rows);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      json: true,
    });

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(rows));
  });

  it("outputs empty JSON array when no rows in json mode", async () => {
    mockQuery.mockResolvedValue([]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      json: true,
    });

    expect(logSpy).toHaveBeenCalledWith("[]");
  });

  // --- Default (CSV) mode ---

  it("outputs a CSV header row and one line per record by default", async () => {
    mockQuery.mockResolvedValue([
      { id: "1", name: "alice" },
      { id: "2", name: "bob" },
    ]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts);

    // Single stdout write: the whole CSV block (row count goes to stderr).
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith("id,name\n1,alice\n2,bob");
  });

  it("quotes cells containing commas, quotes, or newlines", async () => {
    mockQuery.mockResolvedValue([
      { id: "1", text: "hello, world" },
      { id: "2", text: 'say "hi"' },
      { id: "3", text: "line1\nline2" },
    ]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts);

    expect(stdout()).toBe(
      'id,text\n1,"hello, world"\n2,"say ""hi"""\n3,"line1\nline2"',
    );
  });

  it("serializes object/jsonb cells as a single JSON string cell", async () => {
    mockQuery.mockResolvedValue([
      { id: "1", attributes: { model: "gpt-4", nested: { a: 1 } } },
    ]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts);

    expect(stdout()).toBe(
      'id,attributes\n1,"{""model"":""gpt-4"",""nested"":{""a"":1}}"',
    );
  });

  it("renders null/undefined cells as empty fields", async () => {
    mockQuery.mockResolvedValue([{ id: "1", name: null }]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts);

    expect(stdout()).toBe("id,name\n1,");
  });

  it("does not write a row-count summary to stdout in CSV mode", async () => {
    mockQuery.mockResolvedValue([{ id: "1" }, { id: "2" }]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts);

    expect(stdout()).not.toContain("row(s)");
  });

  it("writes nothing to stdout when no rows are returned (CSV mode)", async () => {
    mockQuery.mockResolvedValue([]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts);

    expect(logSpy).not.toHaveBeenCalled();
  });

  // --- --pretty (table) mode ---

  it("prints column headers in pretty mode", async () => {
    mockQuery.mockResolvedValue([{ id: "1", name: "alice" }]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      pretty: true,
    });

    const output = stdout();
    expect(output).toContain("id");
    expect(output).toContain("name");
  });

  it("separates columns with spacing in pretty mode", async () => {
    mockQuery.mockResolvedValue([{ id: "1", name: "alice" }]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      pretty: true,
    });

    // Strip ANSI codes then check column spacing
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping bad chars
    const plain = stdout().replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toMatch(/id\s+name/);
  });

  it("prints each row in pretty mode", async () => {
    mockQuery.mockResolvedValue([
      { id: "1", name: "alice" },
      { id: "2", name: "bob" },
    ]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      pretty: true,
    });

    const output = stdout();
    expect(output).toContain("alice");
    expect(output).toContain("bob");
  });

  it("prints row count summary to stdout in pretty mode", async () => {
    mockQuery.mockResolvedValue([{ id: "1" }, { id: "2" }]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      pretty: true,
    });

    expect(stdout()).toContain("2 row(s)");
  });

  it('prints "No rows returned." to stdout in pretty mode when empty', async () => {
    mockQuery.mockResolvedValue([]);

    await handleSqlQuery(stubClient, "SELECT * FROM spans", {
      ...baseOpts,
      pretty: true,
    });

    expect(logSpy).toHaveBeenCalledWith("No rows returned.");
  });

  // --- Error handling ---
  // The handler no longer owns try/catch — it throws and the wrapper renders
  // the error envelope (see with-client.test.ts). Here we assert it propagates.

  it("propagates query errors to the wrapper", async () => {
    mockQuery.mockRejectedValue(new Error("connection refused"));

    await expect(
      handleSqlQuery(stubClient, "SELECT * FROM spans", baseOpts),
    ).rejects.toThrow("connection refused");
  });

  // --- signal() analysis ---

  it("does not send signalAnalysis when the flag is absent", async () => {
    mockQuery.mockResolvedValue([]);

    await handleSqlQuery(stubClient, "SELECT 1", baseOpts);

    const [query, parameters, options] = mockQuery.mock.calls[0];
    expect(query).toBe("SELECT 1");
    expect(parameters).toEqual({});
    expect(options).not.toHaveProperty("signalAnalysis");
  });

  it("passes --signal-analysis through", async () => {
    mockQuery.mockResolvedValue([]);

    await handleSqlQuery(stubClient, "SELECT 1", {
      ...baseOpts,
      signalAnalysis: "skip",
    });

    expect(mockQuery.mock.calls[0][2].signalAnalysis).toBe("skip");
  });

  it("turns the plan 409 into an analysis_required error with the counts", async () => {
    mockQuery.mockRejectedValue(
      new SqlAnalysisRequiredError("Signal analysis required", {
        traces: 40,
        tracesToAnalyze: 35,
        questions: 2,
      }),
    );

    const err = await handleSqlQuery(stubClient, "SELECT 1", baseOpts).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe("analysis_required");
    expect((err as CliError).exitCode).toBe(25);
    expect((err as CliError).message).toBe(
      "This query asks 2 signal() questions about 40 traces, and 35 traces " +
        "still need analysis. Rerun with --signal-analysis run to analyze " +
        "them with an LLM, or with --signal-analysis skip to return saved " +
        "answers only (unanswered questions read null).",
    );
  });

  /** A query stub that replays a run stream through the callbacks. */
  const runStream = (rows: Array<Record<string, unknown>>) =>
    mockQuery.mockImplementation(
      async (_q: string, _p: unknown, options: Record<string, any>) => {
        options.onAnalysis({ id: "an-1", totalRuns: 40 });
        const progress = {
          doneRuns: 12,
          failedRuns: 1,
          unanswerableRuns: 0,
          totalRuns: 40,
        };
        options.onProgress(progress);
        options.onProgress(progress); // keep-alive with the same counts
        options.onProgress({ ...progress, doneRuns: 40 });
        options.onDone({
          id: "an-1",
          status: "completed",
          unanswerableRuns: 3,
        });
        return rows;
      },
    );

  const withStderrTty = async (isTTY: boolean, fn: () => Promise<void>) => {
    const original = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    Object.defineProperty(process.stderr, "isTTY", {
      value: isTTY,
      configurable: true,
    });
    try {
      await fn();
    } finally {
      if (original) {
        Object.defineProperty(process.stderr, "isTTY", original);
      } else {
        delete (process.stderr as { isTTY?: boolean }).isTTY;
      }
    }
  };

  it("logs one progress line per change when stderr is not a TTY", async () => {
    runStream([{ id: "t1", f: true }]);
    const writeSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    await withStderrTty(false, () =>
      handleSqlQuery(stubClient, "SELECT 1", {
        ...baseOpts,
        signalAnalysis: "run",
        json: true,
      }),
    );

    expect(mockLogger.info.mock.calls.map((c) => c[0])).toEqual([
      "Signal analysis an-1: 40 runs to do",
      "Analyzing: 12/40 runs done (1 failed)",
      "Analyzing: 40/40 runs done (1 failed)",
      "Signal analysis an-1: completed, 3 unanswerable",
    ]);
    expect(writeSpy).not.toHaveBeenCalled();
    // --json keeps stdout to the one JSON document.
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify([{ id: "t1", f: true }]),
    );
  });

  it("redraws a single progress line on a TTY", async () => {
    runStream([{ id: "t1", f: true }]);
    const writeSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    await withStderrTty(true, () =>
      handleSqlQuery(stubClient, "SELECT 1", {
        ...baseOpts,
        signalAnalysis: "run",
      }),
    );

    // All analysis lines are direct writes, in order: the logger's stream is
    // asynchronous and could land after a redraw.
    expect(writeSpy.mock.calls.map((c) => c[0])).toEqual([
      "Signal analysis an-1: 40 runs to do\n",
      "\r\x1b[2KAnalyzing: 12/40 runs done (1 failed)",
      "\r\x1b[2KAnalyzing: 40/40 runs done (1 failed)",
      "\n",
      "Signal analysis an-1: completed, 3 unanswerable\n",
    ]);
    expect(mockLogger.info.mock.calls.map((c) => c[0])).toEqual(["1 row(s)"]);
    // A debug session still records the status lines, not the redraws.
    const captured = getCapturedOutput().stderr ?? "";
    expect(captured).toContain("Signal analysis an-1: 40 runs to do\n");
    expect(captured).toContain(
      "Signal analysis an-1: completed, 3 unanswerable\n",
    );
    expect(captured).not.toContain("Analyzing:");
    // Rows print exactly as without analysis (CSV by default).
    expect(stdout()).toBe("id,f\nt1,true");
  });

  it("ends the progress line before a stream error propagates", async () => {
    mockQuery.mockImplementation(
      async (_q: string, _p: unknown, options: Record<string, any>) => {
        options.onProgress({
          doneRuns: 1,
          failedRuns: 0,
          unanswerableRuns: 0,
          totalRuns: 2,
        });
        throw new Error("Query failed: timeout");
      },
    );
    const writeSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    await withStderrTty(true, async () => {
      await expect(
        handleSqlQuery(stubClient, "SELECT 1", {
          ...baseOpts,
          signalAnalysis: "run",
        }),
      ).rejects.toThrow("Query failed: timeout");
    });

    expect(writeSpy.mock.calls.map((c) => c[0])).toEqual([
      "\r\x1b[2KAnalyzing: 1/2 runs done",
      "\n",
    ]);
  });
});
