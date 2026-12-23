import * as assert from "node:assert";
import { describe, it, mock } from "node:test";

import { LaminarApiError } from "../src/resources/index";
import { SqlAnalysisRequiredError, SqlResource } from "../src/resources/sql";

void describe("SQL Resource Tests", () => {
  void it("should send POST request to correct endpoint", async () => {
    const mockFetch = mock.fn(() => ({
      ok: true,
      json: () => [{ column1: "value1" }],
    }));

    global.fetch = mockFetch as any;

    const sql = new SqlResource("https://api.test.com:443", {
      type: "apiKey",
      key: "test-api-key",
    });
    const query = "SELECT * FROM spans";

    await sql.query(query);

    assert.strictEqual(mockFetch.mock.calls.length, 1);
    const call = mockFetch.mock.calls[0];
    assert.strictEqual(
      (call.arguments as any)[0],
      "https://api.test.com:443/v1/sql/query",
    );

    const requestOptions = (call.arguments as any)[1] as RequestInit;
    assert.strictEqual(requestOptions.method, "POST");

    const body = JSON.parse(requestOptions.body as string);
    assert.strictEqual(body.query, query);
  });

  void it("should parse response array correctly", async () => {
    const mockResponse = {
      data: [
        { name: "span1", output: '{"result": "test"}' },
        { name: "span2", output: '{"result": "test2"}' },
      ],
    };

    const mockFetch = mock.fn(() => ({
      ok: true,
      json: () => mockResponse,
    }));

    global.fetch = mockFetch as any;

    const sql = new SqlResource("https://api.test.com:443", {
      type: "apiKey",
      key: "test-api-key",
    });
    const result = await sql.query("SELECT * FROM spans");

    assert.deepStrictEqual(result, mockResponse.data);
  });

  void it("should handle error responses", async () => {
    const mockFetch = mock.fn(() => ({
      ok: false,
      status: 400,
      text: () => "Bad request",
    }));

    global.fetch = mockFetch as any;

    const sql = new SqlResource("https://api.test.com:443", {
      type: "apiKey",
      key: "test-api-key",
    });

    await assert.rejects(() => sql.query("INVALID QUERY"), /400/);
  });
});

const userToken = {
  type: "userToken" as const,
  token: "jwt",
  projectId: "proj-1",
};

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** An NDJSON response whose body arrives in the given chunks. */
const ndjsonResponse = (chunks: string[]) => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  });
};

const line = (event: unknown) => JSON.stringify(event) + "\n";

void describe("SQL Resource signal analysis", () => {
  void it("cancels the stream when a callback throws", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    // Stays open, like a running analysis: only a cancel ends it.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(line({ type: "analysis", id: "a1", totalRuns: 4 })),
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    global.fetch = mock.fn(
      () =>
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        }),
    ) as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    await assert.rejects(
      () =>
        sql.query(
          "SELECT 1",
          {},
          {
            signalAnalysis: "run",
            onAnalysis: () => {
              throw new Error("callback failed");
            },
          },
        ),
      /callback failed/,
    );
    assert.strictEqual(cancelled, true);
  });

  void it("omits signalAnalysis from the body unless it is set", async () => {
    const mockFetch = mock.fn(() => jsonResponse(200, { data: [] }));
    global.fetch = mockFetch as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    await sql.query("SELECT 1");
    await sql.query("SELECT 1", { a: 1 }, { signalAnalysis: "skip" });

    const [url, first] = mockFetch.mock.calls[0].arguments as any;
    assert.strictEqual(url, "https://api.test.com:443/v1/cli/sql/query");
    assert.deepStrictEqual(JSON.parse(first.body), {
      query: "SELECT 1",
      parameters: {},
    });
    const [, second] = mockFetch.mock.calls[1].arguments as any;
    assert.deepStrictEqual(JSON.parse(second.body), {
      query: "SELECT 1",
      parameters: { a: 1 },
      signalAnalysis: "skip",
    });
  });

  void it("raises SqlAnalysisRequiredError with the counts on a plan 409", async () => {
    global.fetch = mock.fn(() =>
      jsonResponse(409, {
        error: "Signal analysis required",
        code: "analysis_required",
        traces: 40,
        tracesToAnalyze: 35,
        questions: 2,
      }),
    ) as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    await assert.rejects(
      () => sql.query("SELECT signal('q?', 'bool') FROM traces"),
      (err: unknown) => {
        assert.ok(err instanceof SqlAnalysisRequiredError);
        assert.ok(err instanceof LaminarApiError);
        assert.strictEqual(err.status, 409);
        assert.strictEqual(err.code, "analysis_required");
        assert.strictEqual(err.traces, 40);
        assert.strictEqual(err.tracesToAnalyze, 35);
        assert.strictEqual(err.questions, 2);
        return true;
      },
    );
  });

  void it("keeps the code and body of other API errors", async () => {
    global.fetch = mock.fn(() =>
      jsonResponse(429, {
        error: "Too many analyses in progress",
        code: "analysis_limit",
        runs: 100,
        runsInProgress: 9000,
        maxRunsInProgress: 9000,
      }),
    ) as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    await assert.rejects(
      () => sql.query("SELECT 1", {}, { signalAnalysis: "run" }),
      (err: unknown) => {
        assert.ok(err instanceof LaminarApiError);
        assert.ok(!(err instanceof SqlAnalysisRequiredError));
        assert.strictEqual(err.message, "429 Too many analyses in progress");
        assert.strictEqual(err.code, "analysis_limit");
        assert.strictEqual((err.body as any).runsInProgress, 9000);
        return true;
      },
    );
  });

  void it("streams a run through the callbacks and resolves to the rows", async () => {
    const id = "00000000-0000-0000-0000-000000000001";
    const rows = [{ id: "t1", f: true }];
    // Split mid-line to check lines are reassembled across chunks.
    const body =
      line({ type: "analysis", id, totalRuns: 2 }) +
      line({
        type: "progress",
        doneRuns: 1,
        failedRuns: 0,
        unanswerableRuns: 0,
        totalRuns: 2,
      }) +
      line({ type: "preview", data: [{ id: "t1", f: null }] }) +
      line({ type: "rows", data: rows }) +
      line({ type: "done", id, status: "completed", unanswerableRuns: 1 });
    const mockFetch = mock.fn(() =>
      ndjsonResponse([body.slice(0, 30), body.slice(30, 95), body.slice(95)]),
    );
    global.fetch = mockFetch as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    const events: unknown[] = [];
    const result = await sql.query(
      "SELECT id, signal('q?', 'bool') AS f FROM traces",
      {},
      {
        signalAnalysis: "run",
        onAnalysis: (a) => events.push(["analysis", a]),
        onProgress: (p) => events.push(["progress", p]),
        onPreview: (r) => events.push(["preview", r]),
        onDone: (d) => events.push(["done", d]),
      },
    );

    assert.deepStrictEqual(result, rows);
    assert.deepStrictEqual(events, [
      ["analysis", { id, totalRuns: 2 }],
      [
        "progress",
        { doneRuns: 1, failedRuns: 0, unanswerableRuns: 0, totalRuns: 2 },
      ],
      ["preview", [{ id: "t1", f: null }]],
      ["done", { id, status: "completed", unanswerableRuns: 1 }],
    ]);
    const [, init] = mockFetch.mock.calls[0].arguments as any;
    assert.strictEqual(JSON.parse(init.body).signalAnalysis, "run");
  });

  void it("rejects with the message of an error line, after done", async () => {
    const id = "00000000-0000-0000-0000-000000000002";
    global.fetch = mock.fn(() =>
      ndjsonResponse([
        line({ type: "analysis", id, totalRuns: 1 }) +
          line({ type: "error", error: "Query failed: timeout" }) +
          // No trailing newline on the last line.
          JSON.stringify({
            type: "done",
            id,
            status: "completed",
            unanswerableRuns: 0,
          }),
      ]),
    ) as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    let done: unknown;
    await assert.rejects(
      () =>
        sql.query(
          "SELECT 1",
          {},
          { signalAnalysis: "run", onDone: (d) => (done = d) },
        ),
      /^Error: Query failed: timeout$/,
    );
    assert.deepStrictEqual(done, {
      id,
      status: "completed",
      unanswerableRuns: 0,
    });
  });

  void it("rejects when the stream ends without rows", async () => {
    global.fetch = mock.fn(() =>
      ndjsonResponse([line({ type: "analysis", id: "a", totalRuns: 1 })]),
    ) as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    await assert.rejects(
      () => sql.query("SELECT 1", {}, { signalAnalysis: "run" }),
      /stream ended before the query's rows arrived/,
    );
  });

  void it("returns plain JSON rows when a run needs no analysis", async () => {
    global.fetch = mock.fn(() =>
      jsonResponse(200, { data: [{ id: "t1", f: false }] }),
    ) as any;
    const sql = new SqlResource("https://api.test.com:443", userToken);

    const result = await sql.query("SELECT 1", {}, { signalAnalysis: "run" });
    assert.deepStrictEqual(result, [{ id: "t1", f: false }]);
  });
});

void describe("SQL analyses resource", () => {
  const analysis = {
    id: "00000000-0000-0000-0000-000000000003",
    projectId: "proj-1",
    query: "SELECT 1",
    status: "running",
    totalRuns: 4,
    doneRuns: 1,
    failedRuns: 0,
    unanswerableRuns: 0,
    deadline: "2026-12-23T00:00:00Z",
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T00:00:01Z",
    finishedAt: null,
  };

  void it("lists analyses", async () => {
    const mockFetch = mock.fn(() => jsonResponse(200, [analysis]));
    global.fetch = mockFetch as any;

    const result = await new SqlResource("https://api.test.com:443", {
      type: "apiKey",
      key: "k",
    }).analyses.list();

    assert.deepStrictEqual(result, [analysis]);
    const [url, init] = mockFetch.mock.calls[0].arguments as any;
    assert.strictEqual(url, "https://api.test.com:443/v1/sql/analyses");
    assert.strictEqual(init.method, "GET");
    assert.strictEqual(init.headers.Authorization, "Bearer k");
  });

  void it("gets one analysis", async () => {
    const mockFetch = mock.fn(() => jsonResponse(200, analysis));
    global.fetch = mockFetch as any;

    const result = await new SqlResource(
      "https://api.test.com:443",
      userToken,
    ).analyses.get(analysis.id);

    assert.deepStrictEqual(result, analysis);
    const [url, init] = mockFetch.mock.calls[0].arguments as any;
    assert.strictEqual(
      url,
      `https://api.test.com:443/v1/cli/sql/analyses/${analysis.id}`,
    );
    assert.strictEqual(init.headers["x-lmnr-project-id"], "proj-1");
  });

  void it("surfaces a 404 message", async () => {
    global.fetch = mock.fn(() =>
      jsonResponse(404, { error: "Analysis not found" }),
    ) as any;

    await assert.rejects(
      () =>
        new SqlResource("https://api.test.com:443", userToken).analyses.get(
          "nope",
        ),
      /^Error: 404 Analysis not found$/,
    );
  });

  void it("cancels an analysis", async () => {
    const cancelled = { ...analysis, status: "cancelled" };
    const mockFetch = mock.fn(() => jsonResponse(200, cancelled));
    global.fetch = mockFetch as any;

    const result = await new SqlResource(
      "https://api.test.com:443",
      userToken,
    ).analyses.cancel(analysis.id);

    assert.deepStrictEqual(result, cancelled);
    const [url, init] = mockFetch.mock.calls[0].arguments as any;
    assert.strictEqual(
      url,
      `https://api.test.com:443/v1/cli/sql/analyses/${analysis.id}/cancel`,
    );
    assert.strictEqual(init.method, "POST");
  });
});
