/**
 * openinference → Laminar bridge (`Laminar.initialize({ bridges:
 * ["openinference"] })`).
 *
 * Translation runs on `openinference-bridge/fixtures/js-sdk-payloads.json`,
 * what `@arizeai/openinference-instrumentation-openai` 4.7.3 and
 * `-anthropic` 1.0.9 really recorded for a two-call tool loop (see the
 * fixture's README). The bridge tests drive the global OTel provider the way
 * `provider.register()` and `@arizeai/phoenix-otel`'s `register()` set it up,
 * with spans whose openinference attributes are set after start, as
 * openinference's `OITracer` does.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  type Attributes,
  context,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";

import { Laminar, LaminarSpanProcessor } from "../src/index";
import { resolveBridges } from "../src/opentelemetry-lib/bridges";
import { translateOpenInferenceAttributes } from "../src/opentelemetry-lib/bridges/openinference/translate";

type Payloads = Record<
  string,
  { name: string; status: number; attributes: Attributes }[]
>;

const PAYLOADS = JSON.parse(
  readFileSync(
    join(__dirname, "openinference-bridge/fixtures/js-sdk-payloads.json"),
    "utf8",
  ),
) as Payloads;

/** Laminar's copy of a span: its attributes with the translation applied. */
const copy = (attrs: Attributes): Record<string, any> => {
  const out: Record<string, any> = { ...attrs };
  for (const [key, value] of Object.entries(
    translateOpenInferenceAttributes(attrs),
  )) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
};

const spans = (scenario: string) =>
  PAYLOADS[scenario].map((s) => copy(s.attributes));

void describe("openinference translation", () => {
  for (const scenario of ["openai_chat", "openai_responses", "anthropic"]) {
    void it(`${scenario}: the tool-call turn is in the next call's history`, () => {
      const [first, second] = spans(scenario);
      const output = JSON.parse(first["gen_ai.output.messages"]);
      const history = JSON.parse(second["gen_ai.input.messages"]);
      assert.ok(
        history.some(
          (m: unknown) => JSON.stringify(m) === JSON.stringify(output[0]),
        ),
      );
      const call = output[0].content.at(-1);
      assert.equal(call.type, "tool_call");
      assert.equal(call.name, "get_weather");
      assert.deepEqual(JSON.parse(call.arguments), { city: "Paris" });
      assert.deepEqual(history.at(-1), {
        role: "tool",
        content: "Sunny, 20C",
        tool_call_id: call.id,
      });
      assert.deepEqual(history[0], { role: "system", content: "Be brief." });
    });

    void it(`${scenario}: an LLM span in Laminar's shape`, () => {
      const span = spans(scenario)[1];
      assert.equal(span["lmnr.span.type"], "LLM");
      assert.equal(
        span["gen_ai.system"],
        scenario === "anthropic" ? "anthropic" : "openai",
      );
      assert.equal(
        span["gen_ai.request.model"],
        scenario === "anthropic" ? "claude-haiku-4-5" : "gpt-5.4-nano",
      );
      assert.match(span["gen_ai.response.model"], /-20\d\d/);
      assert.ok(span["gen_ai.usage.input_tokens"] > 0);
      assert.equal(
        span["llm.usage.total_tokens"],
        span["gen_ai.usage.input_tokens"] + span["gen_ai.usage.output_tokens"],
      );
      assert.equal(JSON.parse(span["gen_ai.tool.definitions"]).length, 1);
      // The tool definitions the JS instrumentations copy into the
      // invocation parameters are not stored twice.
      assert.equal(
        JSON.parse(span["llm.invocation_parameters"]).tools,
        undefined,
      );
      for (const key of Object.keys(span)) {
        assert.ok(
          !/^llm\.(input_messages|output_messages|tools)\./.test(key),
          key,
        );
      }
      for (const key of [
        "input.value",
        "output.value",
        "input.mime_type",
        "llm.model_name",
        "llm.token_count.prompt",
      ]) {
        assert.equal(span[key], undefined, key);
      }
      assert.equal(span["lmnr.span.input"], undefined);
    });
  }

  void it("maps max_tokens and session / metadata context attributes", () => {
    assert.equal(spans("anthropic")[0]["gen_ai.request.max_tokens"], 300);
    const chat = spans("openai_chat")[0];
    assert.equal(chat["lmnr.association.properties.session_id"], "sess-1");
    assert.equal(chat["lmnr.association.properties.metadata.env"], "test");
    assert.equal(chat["session.id"], "sess-1");
  });

  void it("streamed chat", () => {
    const [span] = spans("openai_chat_stream");
    assert.equal(
      JSON.parse(span["gen_ai.output.messages"])[0].role,
      "assistant",
    );
  });

  void it("chain / tool / agent spans", () => {
    const chain = copy({
      "openinference.span.kind": "CHAIN",
      "input.value": "42",
      "input.mime_type": "text/plain",
      "output.value": '{"a":1}',
      "output.mime_type": "application/json",
    });
    assert.equal(chain["lmnr.span.type"], "DEFAULT");
    // text/plain stays text once app-server parses the payload as JSON.
    assert.equal(JSON.parse(chain["lmnr.span.input"]), "42");
    assert.deepEqual(JSON.parse(chain["lmnr.span.output"]), { a: 1 });
    assert.equal(chain["input.value"], undefined);

    const tool = copy({
      "openinference.span.kind": "TOOL",
      "tool.name": "lookup",
    });
    assert.equal(tool["lmnr.span.type"], "TOOL");
    assert.equal(tool["tool.name"], "lookup");

    const agent = copy({
      "openinference.span.kind": "AGENT",
      "llm.model_name": "gpt-4o",
    });
    assert.equal(agent["lmnr.span.type"], "DEFAULT");
    assert.equal(agent["llm.model_name"], "gpt-4o");
    assert.deepEqual(copy({ plain: true }), { plain: true });
  });

  void it("Completions API, costs, retriever documents, providers", () => {
    const completion = copy({
      "openinference.span.kind": "LLM",
      "llm.model_name": "gpt-3.5-turbo-instruct",
      "llm.prompts.0.prompt.text": "Say hi",
      "llm.choices.0.completion.text": "hi",
      "llm.invocation_parameters": '{"temperature":0.5}',
      "llm.cost.total": 0.002,
      "llm.provider": "google",
      "llm.system": "vertexai",
    });
    assert.deepEqual(JSON.parse(completion["gen_ai.input.messages"]), [
      { role: "user", content: "Say hi" },
    ]);
    assert.deepEqual(JSON.parse(completion["gen_ai.output.messages"]), [
      { role: "assistant", content: "hi" },
    ]);
    assert.equal(completion["gen_ai.request.temperature"], 0.5);
    assert.equal(completion["llm.invocation_parameters"], undefined);
    assert.equal(completion["gen_ai.usage.cost"], 0.002);
    assert.equal(completion["gen_ai.system"], "vertex_ai");

    const retriever = copy({
      "openinference.span.kind": "RETRIEVER",
      "retrieval.documents.0.document.id": "d1",
      "retrieval.documents.0.document.content": "text",
      "retrieval.documents.0.document.metadata": '{"source":"wiki"}',
    });
    assert.deepEqual(JSON.parse(retriever["lmnr.span.output"]), [
      { id: "d1", content: "text", metadata: { source: "wiki" } },
    ]);
  });
});

void describe("openinference bridge", () => {
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
  let laminarExporter = new InMemorySpanExporter();

  const initLaminar = (bridge: "openinference" | "arize" = "openinference") => {
    laminarExporter = new InMemorySpanExporter();
    Laminar.initialize({
      projectApiKey: "test",
      spanProcessor: new LaminarSpanProcessor({
        exporter: laminarExporter,
        disableBatch: true,
      }),
      bridges: [bridge],
    });
  };

  const sourceProvider = () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    return { exporter, provider };
  };

  /** What an openinference instrumentation does: a span on a global tracer,
   * attributes set after start (`OISpan`), then ended. */
  const runScenario = () => {
    const tracer = trace.getTracer(
      "@arizeai/openinference-instrumentation-openai",
      "4.7.3",
    );
    tracer.startActiveSpan("agent", (agent) => {
      agent.setAttributes({
        "openinference.span.kind": "AGENT",
        "input.value": "weather?",
        "input.mime_type": "text/plain",
      });
      const llm = tracer.startSpan("OpenAI Chat Completions");
      llm.setAttributes(PAYLOADS.openai_chat[1].attributes);
      llm.end();
      const failed = tracer.startSpan("failed");
      failed.setAttribute("openinference.span.kind", "CHAIN");
      failed.setStatus({ code: SpanStatusCode.ERROR, message: "kaboom" });
      failed.end();
      agent.end();
    });
  };

  const exported = (spans: ReadableSpan[]) =>
    spans.map((s) => ({ name: s.name, attributes: { ...s.attributes } }));

  afterEach(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
    trace.disable();
  });

  void it("copies the global provider's spans into Laminar, translated, without changing its export", async () => {
    const without = sourceProvider();
    trace.setGlobalTracerProvider(without.provider);
    runScenario();
    trace.disable();

    // Laminar first, the provider registered later (`provider.register()`).
    initLaminar();
    const { exporter, provider } = sourceProvider();
    trace.setGlobalTracerProvider(provider);
    runScenario();

    assert.deepEqual(
      exported(exporter.getFinishedSpans()),
      exported(without.exporter.getFinishedSpans()),
    );
    for (const span of exporter.getFinishedSpans()) {
      assert.ok(
        Object.keys(span.attributes).every(
          (k) => !k.startsWith("lmnr.") && !k.startsWith("gen_ai."),
        ),
      );
    }

    const laminar = new Map(
      laminarExporter.getFinishedSpans().map((s) => [s.name, s]),
    );
    assert.deepEqual(
      [...laminar.keys()].sort(),
      ["OpenAI Chat Completions", "agent", "failed"].sort(),
    );
    const llm = laminar.get("OpenAI Chat Completions")!.attributes;
    assert.equal(llm["lmnr.span.type"], "LLM");
    assert.equal(llm["lmnr.span.bridge.name"], "openinference");
    assert.equal(llm["lmnr.span.bridge.version"], "4.7.3");
    assert.deepEqual(llm["lmnr.span.path"], [
      "agent",
      "OpenAI Chat Completions",
    ]);
    assert.ok(llm["gen_ai.input.messages"]);
    const agent = laminar.get("agent")!.attributes;
    assert.equal(JSON.parse(agent["lmnr.span.input"] as string), "weather?");

    const failed = laminar.get("failed")!;
    assert.deepEqual(
      failed.events.map((e) => [e.name, e.attributes?.["exception.message"]]),
      [["exception", "kaboom"]],
    );
  });

  void it("attaches to a provider registered before initialize, and re-registered Phoenix-style", () => {
    const first = sourceProvider();
    trace.setGlobalTracerProvider(first.provider);
    initLaminar();
    runScenario();
    assert.equal(laminarExporter.getFinishedSpans().length, 3);

    // `@arizeai/phoenix-otel`'s `register()` resets the global slot
    // (`trace.disable()`, a new ProxyTracerProvider) before setting its own.
    trace.disable();
    const second = sourceProvider();
    trace.setGlobalTracerProvider(second.provider);
    runScenario();
    assert.equal(laminarExporter.getFinishedSpans().length, 6);
    assert.equal(second.exporter.getFinishedSpans().length, 3);
  });

  void it('accepts "arize" as an alias, installed once next to "openinference"', () => {
    assert.deepEqual(
      resolveBridges(["arize"]).map((b) => b.name),
      ["openinference"],
    );
    assert.deepEqual(
      resolveBridges(["arize", "openinference"]).map((b) => b.name),
      ["openinference"],
    );

    const { provider } = sourceProvider();
    trace.setGlobalTracerProvider(provider);
    initLaminar("arize");
    assert.equal(
      (provider as any)._activeSpanProcessor._spanProcessors.length,
      2,
    );
    runScenario();
    const spans = laminarExporter.getFinishedSpans();
    assert.equal(spans.length, 3);
    for (const span of spans) {
      assert.equal(span.attributes["lmnr.span.bridge.name"], "openinference");
    }
  });

  void it("leaves a provider that already exports to Laminar alone", () => {
    const own = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [
        new LaminarSpanProcessor({ exporter: own, disableBatch: true }),
      ],
    });
    trace.setGlobalTracerProvider(provider);
    initLaminar();
    runScenario();
    assert.equal(laminarExporter.getFinishedSpans().length, 0);
    assert.equal(own.getFinishedSpans().length, 3);
  });

  void it("detaches on shutdown", async () => {
    const { exporter, provider } = sourceProvider();
    trace.setGlobalTracerProvider(provider);
    initLaminar();
    const processors = (provider as any)._activeSpanProcessor._spanProcessors;
    assert.equal(processors.length, 2);
    await Laminar.shutdown();
    assert.equal(
      (provider as any)._activeSpanProcessor._spanProcessors.length,
      1,
    );
    runScenario();
    assert.equal(exporter.getFinishedSpans().length, 3);
    assert.equal(laminarExporter.getFinishedSpans().length, 0);
  });

  void it("flushes Laminar's copies through the provider's forceFlush", async () => {
    const { provider } = sourceProvider();
    trace.setGlobalTracerProvider(provider);
    laminarExporter = new InMemorySpanExporter();
    Laminar.initialize({
      projectApiKey: "test",
      spanProcessor: new LaminarSpanProcessor({ exporter: laminarExporter }),
      bridges: ["openinference"],
    });
    trace.getTracer("app").startSpan("batched").end();
    assert.equal(laminarExporter.getFinishedSpans().length, 0);
    await provider.forceFlush();
    assert.deepEqual(
      laminarExporter.getFinishedSpans().map((s) => s.name),
      ["batched"],
    );
  });

  void it("flushes Laminar's copies through the provider's shutdown, and keeps Laminar running", async () => {
    const { provider } = sourceProvider();
    trace.setGlobalTracerProvider(provider);
    laminarExporter = new InMemorySpanExporter();
    Laminar.initialize({
      projectApiKey: "test",
      spanProcessor: new LaminarSpanProcessor({ exporter: laminarExporter }),
      bridges: ["openinference"],
    });
    trace.getTracer("app").startSpan("batched").end();
    assert.equal(laminarExporter.getFinishedSpans().length, 0);
    // What an app does before exiting when it only knows its own provider.
    await provider.shutdown();
    assert.deepEqual(
      laminarExporter.getFinishedSpans().map((s) => s.name),
      ["batched"],
    );
    // Laminar's processor was flushed, not shut down.
    Laminar.startSpan({ name: "after" }).end();
    await Laminar.flush();
    assert.deepEqual(
      laminarExporter.getFinishedSpans().map((s) => s.name),
      ["batched", "after"],
    );
  });
});
