# SQL (`sql query`, `sql schema`, `sql analyses`)

- **`signal()` analysis modes come from the API's `signalAnalysis` body field
  (`plan` | `run` | `skip`, default `plan`).** `--signal-analysis` is sent only
  when passed, so the server default applies otherwise. Don't default the flag
  in commander.
- `@lmnr-ai/client`'s `sql.query(sql, parameters, options)` takes the mode and
  the `run` callbacks (`onAnalysis` / `onProgress` / `onPreview` / `onDone`) as
  a THIRD argument. A second-argument options object can't be told apart from
  a parameters record, and existing callers pass parameters there.
- The client picks JSON vs NDJSON by the response `Content-Type`, not by the
  mode: a `run` query with nothing left to analyze answers plain JSON.
- The plan-mode 409 (`code: "analysis_required"`) is `SqlAnalysisRequiredError`
  in the client and `analysisRequired` (exit 25) in the CLI. Other pre-stream
  errors are `LaminarApiError` with `code`/`body` (e.g. 429 `analysis_limit`).
  An `error` line in the stream is a plain `Error`: a `LaminarApiError` would
  prefix the message with the stream's `200`.
- `run` progress: on a TTY the CLI redraws one line with raw
  `process.stderr.write("\r\x1b[2K...")`, and every other line of the run
  goes through `reporter.info`, which ends the redrawn line first and, on a
  TTY, writes directly too, through `emitErr` (not raw `process.stderr.write`)
  so a debug session still records the line. The logger's pino-pretty stream is
  an async SonicBoom (`sync` defaults to false), so a logger line can land after
  a later synchronous redraw and split it. Off a TTY it logs one line per
  CHANGE (keep-alives repeat counts). `preview` lines are ignored by the CLI.
  Stdout only ever gets the final rows, so `--json` stays one JSON document.
- Tests that assert stderr text mock `../../utils/logger`: pino writes to fd 2
  directly, so spying on `process.stderr.write` doesn't see logger lines.
