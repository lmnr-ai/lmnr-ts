# Braintrust bridge (`bridges/braintrust/`, LAM-2627)

`Laminar.initialize({ bridges: ["braintrust"] })` records every span the `braintrust` JS SDK uploads to its project logs as a Laminar span too. Supported: braintrust 3.x and 4.x; dev pin 4.0.0 (exact devDependency, never a runtime one). Verified with the whole suite on 4.0.0, 3.43.0 and 3.0.0 (swap the `node_modules/braintrust` symlink in `packages/lmnr` for an `npm i braintrust@X` scratch install, run `test/braintrust-bridge*.test.ts`, put the symlink back; the compat-mode test skips on 3.x because `@braintrust/otel` 2.x needs braintrust 4). `isAvailable()` is false only when a resolvable `braintrust` is older than 3.0 (1.x / 2.x keep their state in `__inherited_braintrust_state`, which the tap doesn't read); an unresolvable one (bundled apps) is assumed supported, since the tap goes through a global slot. Port of lmnr-python's `opentelemetry_lib/bridges/braintrust/` (read its `AGENTS.md` for the design rationale); keep names, attributes and translation rules in step. The contract shared with the other bridges is in `../AGENTS.md`.

## The tap (`tap.ts`)

- Braintrust isn't OpenTelemetry-based. Every span (`traced`, `startSpan`, `logger.log`, `wrapOpenAI` / `wrapAnthropic` / `wrapAISDK`, the LangChain handler) writes partial rows to `HTTPBackgroundLogger`, which merges them and uploads them to `POST {apiUrl}/logs3` (`{"rows": [...], "api_version": 2}`). The row format is Braintrust's wire protocol, the same from the Python and JS SDKs, so the recorder and translator are shared rules with Python.
- **Hook points, both on the `HTTPBackgroundLogger` prototype** (the first list to check when a Braintrust upgrade breaks the bridge; the same in 3.0.0, 3.43.0 and 4.0.0):
  - `log(items)`: called in the caller's async context. Items are `LazyValue`s computed at flush, so the tap only stores `LaminarContextManager.getContext()` in a `WeakMap` keyed by the item.
  - `unwrapLazyValues(items)`: called once per flush (and by `dumpDroppedEvents`). Resolves to `[rows, attachments]`, rows merged per span and grouped into waves (flat handled too), **after** the masking function. The wrapper attaches its own `.then` to Braintrust's promise and returns that same promise, so Braintrust's rows, timing and rejection are untouched. The reaction is registered before Braintrust's `await`, so it runs first: the tap links each item's `span_id` (from `getSync()`, never computing the value) to its context and hands a JSON copy (`toJson`) of the rows to the recorder before Braintrust goes on.
- **Reaching the class without exporting it:** braintrust doesn't export `HTTPBackgroundLogger` or a state getter. Every copy (CJS, ESM, bundled) shares one global state: `globalThis[Symbol.for("braintrust-state-v4")]` in 4.x (created on first use, e.g. `initLogger`), `Symbol.for("braintrust-state")` in 3.x (created at import). The tap reads both slots. A set slot is attached at once; an empty one gets a configurable accessor whose setter attaches the state when Braintrust stores it (`globalThis[key] = state`), so `Laminar.initialize()` may run before Braintrust creates it (`test/braintrust-bridge-init-order.test.ts`, its own process). `uninstall` puts back a plain writable data property (or deletes an untouched slot). Attaching calls `state.httpLogger()` and patches the instance's prototype once per class (methods feature-detected; a missing `unwrapLazyValues` warns and records nothing, a missing `log` warns and loses nesting). Side effect: the background logger is created at attach time instead of at the first log (it reads its `BRAINTRUST_*` env vars then).
- **Why not `submitLogsRequest` or HTTP:** batches go out in parallel (`Promise.all`), and payloads above `logs3_payload_max_bytes` take the overflow path (`/logs3/overflow`, a signed object-store PUT, then a reference posted to `/logs3`). `unwrapLazyValues` sees every row once, in order, before that. The traffic test compares the uploads with and without the bridge in the direct and overflow modes (ids and wall-clock values normalized, order-insensitive); a mutation of the rows in the tap fails it. Keep it passing.
- `uninstall` restores a method only if it is still our wrapper; wrappers check `tap.active`.

## `@braintrust/otel` compat mode

- JS has no Python-style crash. `setupOtelCompat()` installs `OtelContextManager`, whose `getCurrentSpan()` reads its own `braintrust.span` context key, so a Laminar span is never mistaken for a Braintrust one. `BRAINTRUST_OTEL_COMPAT` in JS only forces hex ids (`id-gen.js`). `getParentSpanIds()` reads `trace.getSpanContext(context.active())`, and `observe` makes its span active there, so a root `traced` inside `observe` gets `root_span_id` = the Laminar trace id and `span_parents` = [the Laminar span id]. The recorder's compat branch (first parent unknown but equal to the captured Laminar span) nests it under that span with its path. Pinned by `nests under Laminar spans in @braintrust/otel's compat mode`, which also checks the raw row. No tap change was needed.

## Rows → spans (`spans.ts`)

Same as Python `spans.py`:

- Only project logs (`log_id == "g"` with a `project_id`) are bridged; experiments, datasets, rows without `span_id` and `_object_delete` rows are skipped. Rows merge by `span_id` (objects key by key, `_is_merge: false` resets); the span is emitted once the merged row has `metrics.end`. Rows for an emitted span (late `logFeedback` scores) are ignored. Bounded maps (10k open, 10k finished, 10k pending contexts).
- `isFunctionCallMarker` drops a TOOL span with `metadata.tool_type == "function_call"` and no output (Python's `wrap_openai` logs one per Responses `function_call` item, duplicating the call and the app's own tool). JS 4.0.0's `wrapOpenAI` logs none (`wrap_openai_responses_tools` fixture: one tool span, the app's). Its OpenAI Agents API instrumentation does set `tool_type: "function_call"`, with the `function_call_output` as output; only a failed / incomplete call has none and is dropped. Ported for parity with Python.
- **Ids** (`spanIdOf` / `traceIdOf`, `../shared/ids.ts` `fnv1a64`, the same function LangSmith uses): span id = the `span_id` when 16 hex digits (4.x default), else FNV-1a of it (3.0's UUID ids); trace id = `root_span_id` when 32 hex digits, a UUID's 128 bits, else FNV-1a. Cross-language vectors from lmnr-python's `span_id_of` / `trace_id_of` are in the test.
- **Nesting:** first `span_parents` entry's node; else the compat branch; else an unknown parent (another process, or started before `install`) by deterministic id without a path; a root with a captured Laminar span joins its trace and path. Spans are built as in the LangSmith bridge (real span from Laminar's provider, tracer `braintrust` / bridge version = the resolved `braintrust/package.json` version, ids stamped over, `dropPathInfo`, parent ids, path overwritten), started in `context.with(<captured context>)` so Laminar's association properties win.
- **Never-ended spans:** `endOpenSpans()` emits open spans latest first with `braintrust.span.incomplete: true`, from `onShutdown` (`Laminar.shutdown()`, before its final flush) and the exit hooks (`../shared/exit.ts`, promoted from the LangSmith bridge; `endOpen` may be async). On `beforeExit` and a sole-listener SIGINT / SIGTERM the hook first flushes the background loggers the tap saw (those with `exitFlushRegistered`, i.e. not `noExitFlush`; JS has no `BRAINTRUST_DISABLE_ATEXIT_FLUSH`), because Braintrust's own `beforeExit` flush may run after ours, then ends the open spans and flushes the span processor. Pinned by the `exit-child.ts` tests.
- **Delivery is at Braintrust's flush** (`flushDelayMs`, or `logger.flush()`), not at span end.

## Translation (`translate.ts`)

Port of Python `translate.py`. JS row shapes that differ from Python's (recorded with 4.0.0):

- `traced` defaults to type `task` (Python `function`); roots have no `span_parents` key (Python `null`); row `id` is 16 hex (Python a UUID).
- Errors are `message\n\nType: message\n    at ...`: the first line is the bare message, so the type comes from the stack line that repeats it (`TypeError: ...`). Python's traceback and `Type: message` first lines still parse.
- `wrapOpenAI` Responses: `input` is the raw request input (a string here) and `instructions` only in `metadata.instructions`; `inputAttributes` prepends it as a system message unless the input already starts with one (Python puts it in the input). The response's `tools: []` lands in metadata and defines no tools.
- `wrapAnthropic` puts `system` first already (Python appends it; `systemFirst` handles both) and its output has no `model`, so there is no `gen_ai.response.model`.
- 4.x runs typed-attachment processing after `unwrapLazyValues`, so inline media reaches Laminar as the app passed it, while Braintrust uploads it as an attachment reference.

## Bridge (`index.ts`)

- `conflictingInstrumentations`: `OpenAI`, `anthropic`, `cohere`, `google_genai`, `openrouter`, `langchain`, `openAIAgents`, `claudeAgentSDK`. Python's set minus the instruments TS doesn't have. There is no AI SDK key (Laminar's AI SDK tracing is opt-in per call, like `wrapAISDK`).
- `inheritsGlobalContext: false`. No private-provider flag: TS Laminar never registers its provider globally, so `BraintrustSpanProcessor` on the global provider can't pick up Laminar's.

## Known gaps

- A `BraintrustState` the app creates itself is only tapped if its background logger is of a class the global state already led the tap to (usually true: one class per copy).
- `dumpDroppedEvents` (`BRAINTRUST_*_PUBLISH_PAYLOADS_DIR`, full queue) also calls `unwrapLazyValues`, so rows Braintrust drops still reach Laminar (as in Python).
- No recorded fixtures for the JS LangChain handler (`@braintrust/langchain-js`) or `wrapAISDK`; the translator handles the LangChain handler's rows by the Python corpus.
- Spans open at `process.exit()` or a hard kill are lost.

## Tests

- `test/braintrust-bridge.test.ts`: ids, translation, both fixture corpora, live tests on a local fake API (`braintrust-bridge/fake-braintrust.ts`, a server or a `fetch` implementation; `newLogger` logs in again with `forceLogin` and resets the cached payload limit, since Braintrust's state is process-wide), process exit (`braintrust-bridge/exit-child.ts`), initialize. `BRAINTRUST_FLUSH_DELAY_MS` is raised so only explicit flushes upload. Rows of a logger whose login hasn't happened yet may go to an earlier test's fake (the background logger keeps its connection until a login replaces it); assert across `fakes` there.
- `test/braintrust-bridge-init-order.test.ts`: `Laminar.initialize()` before Braintrust creates its state.
- `test/braintrust-bridge/fixtures/js-sdk-rows.json`: the rows braintrust 4.0.0 uploaded per integration. Re-record with `npx tsx test/braintrust-bridge/fixtures/record.ts test/braintrust-bridge/fixtures/js-sdk-rows.json` (mocked providers in `braintrust-bridge/providers.ts`, no keys), then `biome check --write`. `python-sdk-rows.json` is a copy of lmnr-python's `tests/test_braintrust/fixtures/python_sdk_rows.json`; refresh it when Python re-records.
