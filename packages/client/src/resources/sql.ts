import type {
  SqlAnalysis,
  SqlAnalysisDoneEvent,
  SqlAnalysisProgressEvent,
  SqlAnalysisStartEvent,
  SqlAnalysisStreamEvent,
  SqlSchema,
  SqlSignalAnalysisMode,
} from "@lmnr-ai/types";

import { BaseResource, LaminarApiError, type LaminarAuth } from "./index";

type SqlRows = Array<Record<string, any>>;

export interface SqlQueryOptions {
  /**
   * What to do when the query's `signal()` questions are not answered yet for
   * every trace it selects. Omitted → the API's default, `plan`.
   *  - `plan`: no LLM calls; rejects with {@link SqlAnalysisRequiredError}.
   *  - `run`: analyze the missing traces, report progress through the
   *    callbacks below, then resolve to the final rows.
   *  - `skip`: return saved answers only; unanswered questions read `null`.
   *
   * Ignored by queries without `signal()`.
   */
  signalAnalysis?: SqlSignalAnalysisMode;
  /** `run`: the analysis started (or attached to, when already running). */
  onAnalysis?: (analysis: Omit<SqlAnalysisStartEvent, "type">) => void;
  /** `run`: progress counts, on change and as a periodic keep-alive. */
  onProgress?: (progress: Omit<SqlAnalysisProgressEvent, "type">) => void;
  /** `run`: rows so far, unanswered questions as `null`. Not the result. */
  onPreview?: (rows: SqlRows) => void;
  /** `run`: the analysis finished, or stopped waiting for it. */
  onDone?: (done: Omit<SqlAnalysisDoneEvent, "type">) => void;
}

/**
 * The query asks `signal()` questions that still need LLM analysis, and the
 * request used the `plan` mode (the default). Re-run it with
 * `signalAnalysis: "run"` to analyze, or `"skip"` to read saved answers only.
 */
export class SqlAnalysisRequiredError extends LaminarApiError {
  /** Traces the query selects. */
  readonly traces: number;
  /** Traces with at least one unanswered question. */
  readonly tracesToAnalyze: number;
  /** Distinct `signal()` questions in the query. */
  readonly questions: number;

  constructor(
    message: string,
    counts: { traces: number; tracesToAnalyze: number; questions: number },
    body?: unknown,
  ) {
    super(409, message, "analysis_required", body);
    this.name = "SqlAnalysisRequiredError";
    this.traces = counts.traces;
    this.tracesToAnalyze = counts.tracesToAnalyze;
    this.questions = counts.questions;
  }
}

const asCount = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const stripType = <T extends { type: string }>({
  type: _type,
  ...rest
}: T): Omit<T, "type"> => rest;

/** `/sql/analyses`: the signal analyses `run`-mode queries started. */
export class SqlAnalysesResource extends BaseResource {
  constructor(baseHttpUrl: string, auth: LaminarAuth) {
    super(baseHttpUrl, auth);
  }

  /** The project's most recent analyses (up to 50), newest first. */
  public async list(): Promise<SqlAnalysis[]> {
    return (await this.request("GET", "")) as SqlAnalysis[];
  }

  public async get(id: string): Promise<SqlAnalysis> {
    return (await this.request(
      "GET",
      `/${encodeURIComponent(id)}`,
    )) as SqlAnalysis;
  }

  /** Stop an analysis. Answers saved so far are kept. */
  public async cancel(id: string): Promise<SqlAnalysis> {
    return (await this.request(
      "POST",
      `/${encodeURIComponent(id)}/cancel`,
    )) as SqlAnalysis;
  }

  private async request(method: string, path: string): Promise<unknown> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/sql/analyses${path}`,
      { method, headers: { ...this.headers() } },
    );
    if (!response.ok) {
      await this.handleErrorMessage(response);
    }
    return await response.json();
  }
}

export class SqlResource extends BaseResource {
  /** Signal analyses started by `signalAnalysis: "run"` queries. */
  public readonly analyses: SqlAnalysesResource;

  constructor(baseHttpUrl: string, auth: LaminarAuth) {
    super(baseHttpUrl, auth);
    this.analyses = new SqlAnalysesResource(baseHttpUrl, auth);
  }

  /**
   * Run a SQL query and resolve to its rows.
   *
   * A query that uses `signal()` may need LLM analysis first; `options`
   * decides what happens then (see {@link SqlQueryOptions.signalAnalysis}).
   * With `run` the API streams progress, so the call resolves once the
   * analysis finishes. It keeps running on the server if the caller goes
   * away, and sending the same query again with `run` attaches to it.
   *
   * @throws {SqlAnalysisRequiredError} `plan` mode, and traces still need
   *   analysis.
   * @throws {LaminarApiError} any other API error; its `code` and `body`
   *   carry the details (e.g. `analysis_limit`).
   * @throws {Error} an `error` line in the `run` stream, with its message.
   */
  public async query(
    sql: string,
    parameters: Record<string, any> = {},
    options: SqlQueryOptions = {},
  ): Promise<SqlRows> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/sql/query`,
      {
        method: "POST",
        headers: {
          ...this.headers(),
          Accept: "application/json, application/x-ndjson",
        },
        body: JSON.stringify({
          query: sql,
          parameters,
          ...(options.signalAnalysis
            ? { signalAnalysis: options.signalAnalysis }
            : {}),
        }),
      },
    );

    if (!response.ok) {
      throw await this.queryError(response);
    }

    // Queries that need no analysis answer plain JSON, whatever the mode.
    const contentType = response.headers?.get?.("content-type") ?? "";
    if (contentType.includes("application/x-ndjson")) {
      return await this.readAnalysisStream(response, options);
    }

    return (await response.json()).data as SqlRows;
  }

  /**
   * Fetch the queryable tables, columns, and enums. Server-rendered from
   * app-server's `query_engine::schema`, so it is the same source that backs
   * the MCP `query_laminar_sql` tool description — never a client-side copy.
   */
  public async schema(): Promise<SqlSchema> {
    const response = await fetch(
      `${this.baseHttpUrl}${this.apiPrefix}/sql/schema`,
      {
        method: "GET",
        headers: {
          ...this.headers(),
        },
      },
    );

    if (!response.ok) {
      await this.handleError(response);
    }

    return (await response.json()) as SqlSchema;
  }

  private async queryError(response: Response): Promise<LaminarApiError> {
    const err = await this.apiError(response);
    if (err.status !== 409 || err.code !== "analysis_required") {
      return err;
    }
    const body = (err.body ?? {}) as Record<string, unknown>;
    const message =
      typeof body.error === "string" && body.error
        ? body.error
        : "Signal analysis required";
    return new SqlAnalysisRequiredError(
      message,
      {
        traces: asCount(body.traces),
        tracesToAnalyze: asCount(body.tracesToAnalyze),
        questions: asCount(body.questions),
      },
      err.body,
    );
  }

  /**
   * Consume a `run` response: one JSON object per line, ending with `rows` (or
   * `error`) and then `done`. Resolves to the `rows` line's data.
   */
  private async readAnalysisStream(
    response: Response,
    options: SqlQueryOptions,
  ): Promise<SqlRows> {
    if (!response.body) {
      throw new Error("Empty analysis stream");
    }

    let rows: SqlRows | undefined;
    let failure: string | undefined;

    const onEvent = (event: SqlAnalysisStreamEvent): void => {
      switch (event.type) {
        case "analysis":
          options.onAnalysis?.(stripType(event));
          break;
        case "progress":
          options.onProgress?.(stripType(event));
          break;
        case "preview":
          options.onPreview?.(event.data ?? []);
          break;
        case "rows":
          rows = event.data ?? [];
          break;
        case "error":
          failure = event.error || "Signal analysis failed";
          break;
        case "done":
          options.onDone?.(stripType(event));
          break;
      }
    };

    const onLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event: SqlAnalysisStreamEvent;
      try {
        event = JSON.parse(trimmed) as SqlAnalysisStreamEvent;
      } catch {
        return; // Not a JSON line; skip it rather than drop the stream.
      }
      if (event && typeof event === "object") onEvent(event);
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          onLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      }
      onLine(buffer + decoder.decode());
    } catch (err) {
      // A callback threw (or the read failed): close the request rather than
      // leave it open until the analysis ends. The analysis keeps running.
      await reader.cancel().catch(() => undefined);
      throw err;
    }

    // A 200 status prefix would mislead here, so these are plain errors.
    if (failure !== undefined) {
      throw new Error(failure);
    }
    if (rows === undefined) {
      throw new Error(
        "The analysis stream ended before the query's rows arrived. " +
          "Send the same query again with signalAnalysis: 'run' to attach " +
          "to the analysis.",
      );
    }
    return rows;
  }
}
