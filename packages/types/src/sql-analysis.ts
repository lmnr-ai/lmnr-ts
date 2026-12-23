/**
 * Wire shapes for `signal()` in Laminar SQL: the `signalAnalysis` mode of
 * `POST /v1/sql/query` (and its `/v1/cli` twin), the NDJSON stream a `run`
 * answers with, and the `/sql/analyses` routes.
 *
 * `signal('question', type)` asks an LLM a question about each trace a query
 * selects. Answers are saved, so a query whose questions are all answered runs
 * like any other query. Otherwise the mode decides:
 *  - `plan` (default): no LLM calls. The API answers 409 with the counts.
 *  - `run`: analyze the missing traces and stream progress, then the rows.
 *  - `skip`: return saved answers only; unanswered questions read `null`.
 */
export type SqlSignalAnalysisMode = "plan" | "run" | "skip";

export type SqlAnalysisStatus =
  | "running"
  | "completed"
  | "cancelled"
  | "expired";

/** One signal analysis: the LLM runs one `run`-mode query started. */
export interface SqlAnalysis {
  id: string;
  projectId: string;
  query: string;
  status: SqlAnalysisStatus;
  totalRuns: number;
  doneRuns: number;
  failedRuns: number;
  unanswerableRuns: number;
  deadline: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** First stream line: the analysis this query started or attached to. */
export interface SqlAnalysisStartEvent {
  type: "analysis";
  id: string;
  totalRuns: number;
}

/** Sent when the counts change, and at least every 15 s as a keep-alive. */
export interface SqlAnalysisProgressEvent {
  type: "progress";
  doneRuns: number;
  failedRuns: number;
  unanswerableRuns: number;
  totalRuns: number;
}

/** Rows so far (unanswered as `null`) while running. Not the result. */
export interface SqlAnalysisPreviewEvent {
  type: "preview";
  data: Array<Record<string, any>>;
}

/** The final rows. */
export interface SqlAnalysisRowsEvent {
  type: "rows";
  data: Array<Record<string, any>>;
}

/** The query failed; sent instead of `rows`. */
export interface SqlAnalysisErrorEvent {
  type: "error";
  error: string;
}

/** Last stream line. */
export interface SqlAnalysisDoneEvent {
  type: "done";
  id: string;
  status: SqlAnalysisStatus;
  unanswerableRuns: number;
}

export type SqlAnalysisStreamEvent =
  | SqlAnalysisStartEvent
  | SqlAnalysisProgressEvent
  | SqlAnalysisPreviewEvent
  | SqlAnalysisRowsEvent
  | SqlAnalysisErrorEvent
  | SqlAnalysisDoneEvent;
