`js-sdk-payloads.json`: the span attributes `@arizeai/openinference-instrumentation-openai` 4.7.3 and
`@arizeai/openinference-instrumentation-anthropic` 1.0.9 really recorded (OTel JS 2.x
`BasicTracerProvider`, `InMemorySpanExporter`, instrumented with `manuallyInstrument`), per scenario:

- `openai_chat`: a two-call tool loop (`get_weather`) on Chat Completions (`gpt-5.4-nano`), inside
  openinference-core's `setSession` / `setMetadata` context.
- `openai_chat_stream`: one streamed chat call with `include_usage`.
- `openai_responses`: the same tool loop on the Responses API, with `instructions`.
- `anthropic`: the same tool loop on Messages (`claude-haiku-4-5`), with a `system` prompt.

Re-record by running those calls and dumping `name`, `status.code` and `attributes` of each finished
span; run `biome check --write` on the file afterwards.
