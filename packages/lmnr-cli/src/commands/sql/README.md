# lmnr-cli sql

Run SQL queries against your Laminar project data.

## Usage

```bash
lmnr-cli sql <command> [options]
```

### Global Options

These options apply to all sql subcommands:

- `--project-api-key <key>` - Project API key (or set `LMNR_PROJECT_API_KEY` env variable)
- `--base-url <url>` - Base URL for the Laminar API (default: https://api.lmnr.ai)
- `--port <port>` - Port for the Laminar API (default: 443)
- `--json` - Output structured JSON to stdout
- `--pretty` - Render results as a human-readable table (default output is CSV)

## Output format

By default `sql query` prints **CSV** to stdout: a header row of column names
followed by one record per line, so results pipe cleanly into other tools and
are easy for agents to parse. Cells containing commas, quotes, or newlines are
quoted per RFC 4180; object/jsonb columns are emitted as a JSON string in a
single cell. The row-count summary is written to stderr, keeping stdout pure CSV.

- `--json` emits a JSON array of row objects instead.
- `--pretty` renders the borderless human-readable table.

## Commands

### `sql query`

Execute a SQL query against your project data.

```bash
lmnr-cli sql query "<query>" [options]
```

**Examples:**

```bash
lmnr-cli sql query "SELECT * FROM spans LIMIT 10"
lmnr-cli sql query "SELECT id, total_cost, status FROM traces LIMIT 20"
lmnr-cli sql query "SELECT * FROM spans LIMIT 10" --json
lmnr-cli sql query "SELECT t.id, s.name FROM traces t JOIN spans s ON t.id = s.trace_id" --json
```

**Options:**

- `--signal-analysis <plan|run|skip>` - What to do when the query's `signal()`
  questions don't have saved answers for every trace yet (see below). When the
  flag is omitted the API's default, `plan`, applies.

#### Asking questions about traces with `signal()`

`signal('question', type)` asks an LLM a question about each trace a query
selects. It is available on Laminar Cloud.

- `type` is `'bool'`, `'string'`, `'number'`, an enum array `['a', 'b', ...]`,
  or a score `[0, max]` with `max` from 1 to 5.
- It goes only in the `SELECT` list of one query over `traces`, with no joins,
  one row per trace. That query's `WHERE` and `LIMIT` are exactly the traces
  analyzed, so filter or aggregate on the answers in an outer query or CTE.
- Answers are saved. A query whose questions are all answered runs like any
  other query, whatever the mode.

Otherwise `--signal-analysis` decides:

| Mode             | Behavior                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------- |
| `plan` (default) | No LLM calls. Fails with the trace and question counts (exit code 25, `analysis_required`). |
| `run`            | Analyzes the missing traces with progress on stderr, then prints the rows.                  |
| `skip`           | Prints saved answers only. Unanswered questions read `null`.                                |

With `run`, stderr shows the analysis id, then `Analyzing: 12/40 runs done (1 failed)`
(redrawn in place on a terminal, one line per change otherwise), then the final
status and the count of runs the LLM could not answer. The rows print exactly
as without analysis (CSV, `--json`, or `--pretty`), so `--json` stdout stays a
single JSON array. An analysis keeps running if the command is interrupted:
run the same query with `--signal-analysis run` again to attach to it.

```bash
# How many traces would be analyzed? (plan is the default)
lmnr-cli sql query "SELECT id, signal('Is the user frustrated?', 'bool') AS f FROM traces WHERE start_time > now() - INTERVAL 1 DAY LIMIT 100"

# Analyze them, then keep only the frustrated ones
lmnr-cli sql query "SELECT * FROM (SELECT id, signal('Is the user frustrated?', 'bool') AS f FROM traces WHERE start_time > now() - INTERVAL 1 DAY LIMIT 100) WHERE f" --signal-analysis run

# Saved answers only, without starting any analysis
lmnr-cli sql query "SELECT id, signal('Which tool failed?', ['search', 'browser', 'none']) AS tool FROM traces LIMIT 100" --signal-analysis skip --json
```

### `sql analyses`

List, inspect, and cancel the signal analyses that `--signal-analysis run`
queries started. All three accept `--json`.

```bash
lmnr-cli sql analyses list                 # Up to 50 recent analyses, newest first
lmnr-cli sql analyses get <analysis-id>    # Status, progress, and the query
lmnr-cli sql analyses cancel <analysis-id> # Stop it; answers saved so far are kept
```

### `sql schema`

Show available tables and their columns.

```bash
lmnr-cli sql schema
```

## Available Tables

### `spans`

| Column         | Type                        |
| -------------- | --------------------------- |
| span_id        | UUID                        |
| name           | String                      |
| span_type      | String (DEFAULT, LLM, TOOL) |
| start_time     | DateTime64                  |
| end_time       | DateTime64                  |
| duration       | Float64                     |
| input_cost     | Float64                     |
| output_cost    | Float64                     |
| total_cost     | Float64                     |
| input_tokens   | Int64                       |
| output_tokens  | Int64                       |
| total_tokens   | Int64                       |
| request_model  | String                      |
| response_model | String                      |
| model          | String                      |
| trace_id       | UUID                        |
| provider       | String                      |
| path           | String                      |
| input          | String                      |
| output         | String                      |
| status         | String                      |
| parent_span_id | UUID                        |
| attributes     | String                      |
| tags           | Array(String)               |

### `traces`

| Column              | Type          |
| ------------------- | ------------- |
| id                  | UUID          |
| start_time          | DateTime64    |
| end_time            | DateTime64    |
| input_tokens        | Int64         |
| output_tokens       | Int64         |
| total_tokens        | Int64         |
| input_cost          | Float64       |
| output_cost         | Float64       |
| total_cost          | Float64       |
| duration            | Float64       |
| metadata            | String        |
| session_id          | String        |
| user_id             | String        |
| status              | String        |
| top_span_id         | UUID          |
| top_span_name       | String        |
| top_span_type       | String        |
| trace_type          | String        |
| tags                | Array(String) |
| has_browser_session | Bool          |

### `events`

| Column     | Type       |
| ---------- | ---------- |
| id         | UUID       |
| type       | String     |
| name       | String     |
| span_id    | UUID       |
| timestamp  | DateTime64 |
| attributes | String     |

### `signal_events`

| Column    | Type       |
| --------- | ---------- |
| id        | UUID       |
| signal_id | UUID       |
| trace_id  | UUID       |
| run_id    | UUID       |
| name      | String     |
| payload   | String     |
| timestamp | DateTime64 |

### `signal_runs`

| Column     | Type       |
| ---------- | ---------- |
| signal_id  | UUID       |
| job_id     | UUID       |
| trigger_id | UUID       |
| run_id     | UUID       |
| trace_id   | UUID       |
| status     | String     |
| event_id   | UUID       |
| updated_at | DateTime64 |

### `evaluation_datapoints`

| Column                       | Type       |
| ---------------------------- | ---------- |
| id                           | UUID       |
| evaluation_id                | UUID       |
| data                         | String     |
| target                       | String     |
| metadata                     | String     |
| executor_output              | String     |
| index                        | UInt64     |
| trace_id                     | UUID       |
| group_id                     | String     |
| scores                       | String     |
| created_at                   | DateTime64 |
| dataset_id                   | UUID       |
| dataset_datapoint_id         | UUID       |
| dataset_datapoint_created_at | DateTime64 |

### `dataset_datapoints`

| Column     | Type       |
| ---------- | ---------- |
| id         | UUID       |
| created_at | DateTime64 |
| dataset_id | UUID       |
| data       | String     |
| target     | String     |
| metadata   | String     |
