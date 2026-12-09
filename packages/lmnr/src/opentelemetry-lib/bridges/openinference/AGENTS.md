# openinference bridge (LAM-2685)

`Laminar.initialize({ bridges: ["openinference"] })` sends every span the global OpenTelemetry SDK provider ends to Laminar too, translated to Laminar's attributes. One bridge covers Arize Phoenix (`@arizeai/phoenix-otel`'s `register()`), Arize AX (its docs set up a plain `NodeTracerProvider` with an OTLP exporter) and any app that runs `@arizeai/openinference-instrumentation-*` on its own provider: all of them are plain OpenTelemetry plus openinference's semantic conventions. Port of lmnr-python's `bridges/openinference/` (its `AGENTS.md` has the design reasoning: why not app-server, why not openinference's own GenAI conversion). Verified end to end against a local Laminar with `@arizeai/phoenix-otel` 3.1.1, `-instrumentation-openai` 4.7.3 and `-anthropic` 1.0.9.

## Hook: the global `ProxyTracerProvider` (`index.ts`)

- Not `OITracer`, unlike Python: the JS instrumentations do wrap their tracer in `@arizeai/openinference-core`'s `OITracer`, but each one may resolve its own copy of that package (npm nests them by version), and Laminar would have to load it to patch it, which a bundled app can't do (the lesson from the Langfuse bridge). The tracer under it comes from the global provider unless `setTracerProvider` was called. So the bridge attaches to the provider the global slot delegates to, and catches later registrations by wrapping `setDelegate` on `ProxyTracerProvider.prototype` (Laminar's api copy, i.e. the app's) and on the prototype of whatever `trace.getTracerProvider()` returns at install (another api copy, if the global was registered through one). `provider.register()`, `trace.setGlobalTracerProvider` and Phoenix's `register()` (which first calls `trace.disable()`, so a NEW `ProxyTracerProvider`) all go through `setDelegate`.
- **Attach = assign a new array to the multi span processor's `_spanProcessors`** (`_activeSpanProcessor` in OTel JS v2 / v3, `activeSpanProcessor` in v1). Every tracer of the provider shares that object, so tracers created before the attach see the processor too. A new array, never `push`: the provider may share the array the app passed as `spanProcessors`. There is no public "add processor after construction" in v2 / v3.
- A provider whose processors already include a `LaminarSpanProcessor` is skipped (the app exports it to Laminar already). Laminar's own provider is never global, so it is never a candidate.
- `uninstall` restores `setDelegate` only where it is still our wrapper (`Symbol.for` marker) and filters the processor out of every multi it was added to.
- **Two api copies.** Phoenix 3.x uses OTel v3 (api 1.10); the openinference instrumentations nest api 1.9.1. In a fresh `npm i` Phoenix and Laminar share the top-level 1.10 and the bridge works whichever of `Laminar.initialize()` / `register()` runs first. In an app whose top-level api is 1.9 (an existing OTel v1 / v2 app), Phoenix nests its own 1.10: if Laminar initializes first, its api copy stamps the global registry and Phoenix's `setGlobalTracerProvider` is refused (the package `AGENTS.md` "Why a second api copy breaks apps"), so Phoenix's provider is invisible. Calling `Laminar.initialize()` after `register()` works in both layouts; the public docs say so.

## Which spans reach Laminar

- Every span ending on the attached provider (what Arize / Phoenix receive), including non-openinference instrumentations sharing that provider; mirroring the destination keeps traces whole. Same policy as Python.
- Spans that started before the attach have no `onStart` record and are skipped in `onEnd`.
- Not covered: providers that are never registered globally (`register({ global: false })`, `registerInstrumentations({ tracerProvider })` / `instrumentation.setTracerProvider(p)` with an unregistered `p`), and a `ProxyTracer` that cached its delegate before the provider was swapped by a later `trace.disable()` (OTel's own behavior, Arize's export misses those too).

## Copy, never mutate

- `shared/mirror.ts` (`startShadow` / `endCopy`), shared with the Langfuse bridge: Laminar's `onStart` runs on a shadow (`Object.create(span)` with its own attribute bag), and `onEnd` gets a copy with merged attributes, the translation (a value of `undefined` drops the key from the copy only) and, for an ERROR status without an `exception` event, a synthesized one. "leaves the source export unchanged" in `test/openinference-bridge.test.ts` compares the source export with and without the bridge.
- One processor per install, shared by every provider; `forceFlush` flushes Laminar's processor, so `provider.forceFlush()` (what Arize / Phoenix docs tell apps to call) flushes Laminar's copies too. `shutdown` is a no-op: Laminar's processor is shut down by `Laminar.shutdown()`.
- `lmnr.span.bridge.name=openinference`; `lmnr.span.bridge.version` is the span's instrumentation scope version when the scope name contains `openinference` (`@arizeai/openinference-instrumentation-openai` reports its own package version). Python stamps the installed `openinference-instrumentation` version instead, since there every span goes through it.
- `inheritsGlobalContext`: Laminar spans (`observe`) and openinference spans nest in one trace.
- `conflictingInstrumentations` is `LLM_INSTRUMENTATIONS`, as Langfuse.

## Translation (`translate.ts`, `../shared/openinference.ts`)

- Same rules as lmnr-python's `bridges/openinference/translate.py`; keep them in step (span kind → type, model / provider with aliases, tokens without summing cache, costs, invocation parameters through `requestParameterAttributes`, messages through `normalizeMessages`, tool definitions, `input.value` / `output.value` with `text/plain` JSON-encoded, retrieval documents, `session.id` / `user.id` / `metadata` / `tag.tags` → association properties). Python's `AGENTS.md` explains each rule.
- `shared/openinference.ts` holds the constants and the flat-attribute reader (`collectIndexed`, `messageToGenAI`, `toolToGenAI`). `shared/messages.ts`'s `normalizePart` unwraps openinference's `{message_content: {...}}` parts and Anthropic's `{message_content: {type: "tool_use"}, tool_call}` pair, as Python's does.

## Tests

- `test/openinference-bridge.test.ts`: translation of `test/openinference-bridge/fixtures/js-sdk-payloads.json` (what the OpenAI and Anthropic openinference instrumentations really recorded for a two-call tool loop; re-record notes in `fixtures/README.md`), and the bridge on plain SDK providers: registered before / after `initialize`, Phoenix-style `trace.disable()` + re-register, LaminarSpanProcessor skip, detach on shutdown, flush.
- **No `@arizeai/*` devDependency.** `@arizeai/openinference-core` pulls a second `@opentelemetry/api` into the workspace (see the package `AGENTS.md`), and its latest version is newer than the workspace's `minimumReleaseAge`. Tests use plain tracers with the recorded attributes; end-to-end runs use a scratch app.
