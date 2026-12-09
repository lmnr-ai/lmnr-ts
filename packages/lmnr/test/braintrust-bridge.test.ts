/**
 * Braintrust → Laminar bridge (`Laminar.initialize({ bridges: ["braintrust"] })`)
 * on the braintrust devDependency (pinned). Braintrust's API is a local fake
 * (`braintrust-bridge/fake-braintrust.ts`), LLM HTTP a mocked `fetch`.
 *
 * - "ids": span / trace ids, with vectors computed by lmnr-python's
 *   `span_id_of` / `trace_id_of` (they must agree byte for byte).
 * - "fixtures": the rows braintrust 4.0.0 (JS) and 0.54.0 (Python) uploaded
 *   for each integration (`braintrust-bridge/fixtures/`), replayed through
 *   the recorder.
 * - "live": the real SDK end to end.
 *
 * The state-before-Laminar order is covered by
 * `braintrust-bridge-init-order.test.ts` (its own process).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

import { resetOtelCompat, setupOtelCompat } from "@braintrust/otel";
import {
  InMemorySpanExporter,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import {
  currentSpan,
  init,
  initLogger,
  setMaskingFunction,
  startSpan,
  traced,
  wrapOpenAI,
} from "braintrust";
import OpenAI from "openai";

import { Laminar, LaminarSpanProcessor, observe } from "../src/index";
import { BraintrustBridge } from "../src/opentelemetry-lib/bridges/braintrust";
import {
  BraintrustSpanRecorder,
  spanIdOf,
  traceIdOf,
} from "../src/opentelemetry-lib/bridges/braintrust/spans";
import { exceptionAttributes } from "../src/opentelemetry-lib/bridges/braintrust/translate";
import { _configuration } from "../src/opentelemetry-lib/configuration";
import { LaminarContextManager } from "../src/opentelemetry-lib/tracing/context";
import { FakeBraintrust } from "./braintrust-bridge/fake-braintrust";
import { openaiFetch } from "./braintrust-bridge/providers";

// Only explicit flushes upload, so batches are deterministic. Read when the
// background logger is created, after these imports (4.x creates its state
// on first use).
process.env.BRAINTRUST_FLUSH_DELAY_MS = "600000";

type Json = Record<string, any>;

// The tests also pass on braintrust 3.x (`bridges/braintrust/AGENTS.md`).
const BRAINTRUST_VERSION: string = JSON.parse(
  readFileSync(require.resolve("braintrust/package.json"), "utf8"),
).version;

/** Braintrust's global state slot: 4.x, else 3.x (created at import). */
const stateKey = (): symbol => {
  const v4 = Symbol.for("braintrust-state-v4");
  return (globalThis as unknown as Record<symbol, unknown>)[v4]
    ? v4
    : Symbol.for("braintrust-state");
};

// ---------------------------------------------------------------------------
// Pipelines and helpers
// ---------------------------------------------------------------------------

const laminarExporter = new InMemorySpanExporter();

const initLaminar = (props: Record<string, unknown> = {}) =>
  Laminar.initialize({
    projectApiKey: "test",
    spanProcessor: new LaminarSpanProcessor({
      exporter: laminarExporter,
      disableBatch: true,
    }),
    bridges: ["braintrust"],
    ...props,
  });

const lmSpans = () => laminarExporter.getFinishedSpans();
const byName = (name: string, spans = lmSpans()): ReadableSpan => {
  const span = spans.find((s) => s.name === name);
  assert.ok(span, `no span named ${name} in ${spans.map((s) => s.name)}`);
  return span;
};
const allNamed = (name: string, spans = lmSpans()): ReadableSpan[] =>
  spans.filter((s) => s.name === name);
const parentId = (span: ReadableSpan): string | undefined =>
  (span as any).parentSpanContext?.spanId ?? (span as any).parentSpanId;
const json = (span: ReadableSpan, key: string): unknown => {
  const value = span.attributes[key];
  assert.strictEqual(typeof value, "string", `${span.name} has no ${key}`);
  return JSON.parse(value as string);
};

/**
 * A project logger on a fresh fake Braintrust API. Braintrust's state is
 * process-wide, so it logs in again, and the background logger's cached
 * payload limit is reset for the new fake's `/version`.
 */
const newLogger = async (logs3PayloadMaxBytes: number | null = null) => {
  const fake = await new FakeBraintrust(logs3PayloadMaxBytes).start();
  const logger = initLogger({
    projectName: "p",
    apiKey: "sk-test",
    appUrl: fake.url,
    forceLogin: true,
  });
  const state = (globalThis as unknown as Record<symbol, any>)[stateKey()];
  state.httpLogger()._maxRequestSizePromise = null;
  return { fake, logger };
};

const fakes: FakeBraintrust[] = [];
const track = <T extends { fake: FakeBraintrust }>(value: T): T => {
  fakes.push(value.fake);
  return value;
};

const VOLATILE_KEYS = new Set([
  "created",
  "start",
  "end",
  "time_to_first_token",
  "exec_counter",
  "caller_lineno",
  "size_bytes",
  "byte_size",
]);
// Hex ids, and UUIDs (braintrust 3.0).
const ID = /^[0-9a-f]{16}$|^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f-]{27}$/;

/** A request body with ids and wall-clock values masked. */
const normalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "string") return ID.test(value) ? "<id>" : value;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !VOLATILE_KEYS.has(key))
      .map(([key, v]) => [key, normalize(v)]),
  );
};

/**
 * Braintrust's uploads, normalized and sorted: batches are posted in
 * parallel, so their order isn't fixed.
 */
const normalizedUploads = (fake: FakeBraintrust): string[] =>
  fake
    .uploads()
    .map(({ method, path, body }) =>
      JSON.stringify({ method, path, body: normalize(JSON.parse(body)) }),
    )
    .sort();

/** A traced agent with a tool and an LLM call, a direct span and an error. */
const workload = async (logger: ReturnType<typeof initLogger>) => {
  await traced(
    async (span) => {
      currentSpan().log({
        metadata: { session_id: "s-1", user_id: "u-1", env: "test" },
        tags: ["t1"],
      });
      span.log({ input: { q: "hello" } });
      await traced(
        async (tool) => {
          tool.log({ input: { query: "hello" }, output: ["a", "b"] });
        },
        { name: "search", type: "tool" },
      );
      await traced(
        async (llm) => {
          llm.log({
            input: [{ role: "user", content: "hello" }],
            output: [{ role: "assistant", content: "hi" }],
            metadata: { model: "gpt-4o", provider: "openai" },
            metrics: { prompt_tokens: 3, completion_tokens: 2, tokens: 5 },
          });
        },
        { name: "llm-call", type: "llm" },
      );
      span.log({ output: "hi" });
    },
    { name: "agent" },
  );
  const direct = logger.startSpan({ name: "direct", event: { input: "x" } });
  direct.log({ output: "y", tags: ["direct"] });
  direct.end();
  await traced(
    async (span) => {
      // Larger than the overflow test's payload limit.
      span.log({ input: { document: "x".repeat(4000) } });
      throw new Error("bad input");
    },
    { name: "boom" },
  ).catch(() => undefined);
  await logger.flush();
};

// ---------------------------------------------------------------------------
// ids and translation
// ---------------------------------------------------------------------------

void describe("Braintrust bridge ids", () => {
  void it("matches lmnr-python's span_id_of / trace_id_of", () => {
    // Computed with lmnr-python's `bridges/braintrust/spans.py`.
    const spanIds: [string, string][] = [
      ["77bf8ad11a3f7643", "77bf8ad11a3f7643"],
      ["ABCDEF0123456789", "abcdef0123456789"],
      ["0000000000000000", "0000000000000001"],
      ["1f7f8c59-6b5a-4d0e-9f5c-0b2f1e7a9c11", "012876e4b7dd7052"],
      ["span-1", "064142ad097a3b2f"],
    ];
    for (const [input, expected] of spanIds) {
      assert.strictEqual(spanIdOf(input), expected, input);
    }
    const traceIds: [string, string][] = [
      ["b682fce82a8b37c9903ff41c7aad3f32", "b682fce82a8b37c9903ff41c7aad3f32"],
      [
        "1f7f8c59-6b5a-4d0e-9f5c-0b2f1e7a9c11",
        "1f7f8c596b5a4d0e9f5c0b2f1e7a9c11",
      ],
      ["root-1", "0000000000000000f86dff2487670c4b"],
      ["00000000000000000000000000000000", "00000000000000000000000000000001"],
    ];
    for (const [input, expected] of traceIds) {
      assert.strictEqual(traceIdOf(input), expected, input);
    }
  });
});

void describe("Braintrust bridge translation", () => {
  void it("parses JS and Python error strings", () => {
    const cases: [unknown, string, string][] = [
      // JS `traced`: the message, then the stack.
      [
        "bad input\n\nError: bad input\n    at f (a.js:1:2)",
        "Error",
        "bad input",
      ],
      [
        "x is off\n\nTypeError: x is off\n    at f (a.js:1:2)",
        "TypeError",
        "x is off",
      ],
      ["Error: boom\n    at f (a.js:1:2)", "Error", "boom"],
      ["TypeError: x is not a function", "TypeError", "x is not a function"],
      [
        'Traceback (most recent call last):\n  File "a.py", line 1\nValueError: bad',
        "ValueError",
        "bad",
      ],
      ["something broke", "Error", "something broke"],
      [{ code: 1 }, "Error", '{"code":1}'],
    ];
    for (const [error, type, message] of cases) {
      const out = exceptionAttributes(error);
      assert.deepStrictEqual(
        [out["exception.type"], out["exception.message"]],
        [type, message],
        String(error),
      );
    }
  });
});

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const loadCorpus = (file: string): Record<string, Json[]> =>
  JSON.parse(
    readFileSync(join(__dirname, "braintrust-bridge/fixtures", file), "utf8"),
  );
const JS_ROWS = loadCorpus("js-sdk-rows.json");
const PYTHON_ROWS = loadCorpus("python-sdk-rows.json");

const replay = (rows: Json[]): ReadableSpan[] => {
  laminarExporter.reset();
  const recorder = new BraintrustSpanRecorder("test");
  recorder.onRows(structuredClone(rows));
  return lmSpans();
};

const toolCallTurn = (id: string, args: unknown, text?: string) => ({
  role: "assistant",
  content: [
    ...(text ? [{ type: "text", text }] : []),
    { type: "tool_call", id, name: "get_weather", arguments: args },
  ],
});

for (const [sdk, corpus] of [
  ["JS 4.0.0", JS_ROWS],
  ["Python 0.54.0", PYTHON_ROWS],
] as const) {
  void describe(`Braintrust bridge fixtures (${sdk})`, () => {
    beforeEach(async () => {
      if (Laminar.initialized()) await Laminar.shutdown();
      initLaminar({ bridges: [] });
    });

    after(async () => {
      if (Laminar.initialized()) await Laminar.shutdown();
    });

    void it("traced: tree, types, session, user, tags, trace metadata", () => {
      const spans = replay(corpus.traced);
      const agent = byName("agent", spans);
      const search = byName("search", spans);
      const llm = byName("llm-call", spans);
      const row = corpus.traced.find(
        (r) => r.span_attributes?.name === "agent",
      )!;
      assert.strictEqual(agent.spanContext().spanId, row.span_id);
      assert.strictEqual(agent.spanContext().traceId, row.root_span_id);
      assert.strictEqual(parentId(agent), undefined);
      for (const child of [search, llm]) {
        assert.strictEqual(parentId(child), agent.spanContext().spanId);
        assert.strictEqual(
          child.spanContext().traceId,
          agent.spanContext().traceId,
        );
      }
      assert.deepStrictEqual(search.attributes["lmnr.span.path"], [
        "agent",
        "search",
      ]);
      assert.deepStrictEqual(search.attributes["lmnr.span.parent_path"], [
        "agent",
      ]);
      assert.strictEqual(
        agent.attributes["lmnr.span.bridge.name"],
        "braintrust",
      );
      assert.strictEqual(agent.attributes["lmnr.span.type"], "DEFAULT");
      assert.deepStrictEqual(json(agent, "lmnr.span.input"), { q: "hello" });
      assert.deepStrictEqual(json(agent, "lmnr.span.output"), "hi");
      const assoc = "lmnr.association.properties";
      assert.strictEqual(agent.attributes[`${assoc}.session_id`], "s-1");
      assert.strictEqual(agent.attributes[`${assoc}.user_id`], "u-1");
      assert.deepStrictEqual(agent.attributes[`${assoc}.tags`], ["t1"]);
      assert.strictEqual(agent.attributes[`${assoc}.metadata.env`], "test");
      assert.strictEqual(
        agent.attributes[`${assoc}.metadata.session_id`],
        undefined,
      );

      assert.strictEqual(search.attributes["lmnr.span.type"], "TOOL");
      assert.strictEqual(search.attributes["gen_ai.tool.name"], "search");

      assert.strictEqual(llm.attributes["lmnr.span.type"], "LLM");
      assert.deepStrictEqual(json(llm, "gen_ai.input.messages"), [
        { role: "system", content: "be brief" },
        { role: "user", content: "hello" },
      ]);
      assert.deepStrictEqual(json(llm, "gen_ai.output.messages"), [
        { role: "assistant", content: "hi" },
      ]);
      assert.strictEqual(llm.attributes["gen_ai.request.model"], "gpt-4o");
      assert.strictEqual(llm.attributes["gen_ai.system"], "openai");
      assert.strictEqual(llm.attributes["gen_ai.usage.input_tokens"], 3);
      assert.strictEqual(llm.attributes["gen_ai.usage.output_tokens"], 2);
      assert.strictEqual(llm.attributes["llm.usage.total_tokens"], 5);
      // Not a root: its metadata stays on the span, not the trace.
      assert.ok(
        !Object.keys(llm.attributes).some((k) =>
          k.startsWith(`${assoc}.metadata`),
        ),
      );
    });

    void it("an error becomes an exception event", () => {
      const boom = byName("boom", replay(corpus.traced_error));
      assert.strictEqual(boom.status.code, 2);
      const [event] = boom.events;
      assert.strictEqual(event.name, "exception");
      const type = sdk.startsWith("JS") ? "Error" : "ValueError";
      assert.strictEqual(event.attributes?.["exception.type"], type);
      assert.strictEqual(event.attributes?.["exception.message"], "bad input");
      assert.strictEqual(boom.status.message, `${type}: bad input`);
      assert.ok(event.attributes?.["exception.stacktrace"]);
    });

    void it("logger.log: one root span", () => {
      const spans = replay(corpus.logger_log);
      assert.strictEqual(spans.length, 1);
      const [root] = spans;
      assert.deepStrictEqual(json(root, "lmnr.span.input"), { q: "x" });
      assert.strictEqual(
        root.attributes["lmnr.association.properties.user_id"],
        "u-2",
      );
      assert.deepStrictEqual(
        root.attributes["lmnr.association.properties.tags"],
        ["direct"],
      );
    });

    void it("wrapOpenAI: a tool call turn hashes the same in output and next input", () => {
      const spans = replay(corpus.wrap_openai_tools);
      const loop = byName("tool_loop", spans);
      const [first, second] = allNamed("Chat Completion", spans);
      for (const llm of [first, second]) {
        assert.strictEqual(parentId(llm), loop.spanContext().spanId);
        assert.strictEqual(
          llm.attributes["gen_ai.request.model"],
          "gpt-4o-mini",
        );
        assert.strictEqual(llm.attributes["gen_ai.system"], "openai");
        assert.strictEqual(
          (json(llm, "gen_ai.tool.definitions") as Json[])[0].function.name,
          "get_weather",
        );
        assert.strictEqual(llm.attributes["gen_ai.usage.input_tokens"], 20);
        assert.strictEqual(
          llm.attributes["gen_ai.usage.cache_read.input_tokens"],
          4,
        );
        assert.strictEqual(
          llm.attributes["gen_ai.usage.reasoning.output_tokens"],
          2,
        );
        assert.ok(
          "time_to_first_token" in (json(llm, "braintrust.metrics") as Json),
        );
      }
      assert.strictEqual(first.attributes["gen_ai.request.temperature"], 0.2);
      const turn = toolCallTurn("call_1", '{"city": "Paris"}');
      assert.deepStrictEqual(json(first, "gen_ai.output.messages"), [turn]);
      assert.deepStrictEqual(json(second, "gen_ai.input.messages"), [
        { role: "user", content: "Weather in Paris?" },
        turn,
        { role: "tool", content: "sunny", tool_call_id: "call_1" },
      ]);
      assert.deepStrictEqual(json(second, "gen_ai.output.messages"), [
        { role: "assistant", content: "It is sunny in Paris." },
      ]);
    });

    void it("wrapOpenAI stream: the reduced completion", () => {
      const llm = byName("Chat Completion", replay(corpus.wrap_openai_stream));
      assert.deepStrictEqual(json(llm, "gen_ai.output.messages"), [
        { role: "assistant", content: "Hello" },
      ]);
      assert.strictEqual(llm.attributes["gen_ai.usage.output_tokens"], 2);
      assert.strictEqual(
        (json(llm, "braintrust.metadata") as Json).stream,
        true,
      );
    });

    void it("wrapOpenAI Responses: instructions as the system message", () => {
      const llm = byName(
        "openai.responses.create",
        replay(corpus.wrap_openai_responses),
      );
      assert.deepStrictEqual(json(llm, "gen_ai.input.messages"), [
        { role: "system", content: "Be nice" },
        { role: "user", content: "Hi" },
      ]);
      assert.deepStrictEqual(json(llm, "gen_ai.output.messages"), [
        { role: "assistant", content: "Hi!" },
      ]);
      assert.strictEqual(
        llm.attributes["gen_ai.request.model"],
        "gpt-4.1-mini",
      );
      assert.strictEqual(llm.attributes["gen_ai.usage.input_tokens"], 10);
      // An empty `tools: []` from the response defines no tools.
      assert.strictEqual(llm.attributes["gen_ai.tool.definitions"], undefined);
    });

    void it("wrapOpenAI Responses tool loop: one tool span, the app's", () => {
      const spans = replay(corpus.wrap_openai_responses_tools);
      // Python's wrapper also logs a `function_call` marker tool span per
      // call, which isn't bridged; JS 4.0.0 logs none.
      const tools = spans.filter(
        (s) => s.attributes["lmnr.span.type"] === "TOOL",
      );
      assert.deepStrictEqual(
        tools.map((s) => s.name),
        ["get_weather"],
      );
      assert.deepStrictEqual(json(tools[0], "lmnr.span.output"), "sunny");
      const [first, second] = allNamed("openai.responses.create", spans);
      const [turn] = json(first, "gen_ai.output.messages") as Json[];
      assert.strictEqual(turn.content[0].type, "tool_call");
      assert.strictEqual(turn.content[0].id, "call_1");
      const history = json(second, "gen_ai.input.messages") as Json[];
      assert.deepStrictEqual(history[1], turn);
      assert.deepStrictEqual(history[2], {
        role: "tool",
        content: "sunny",
        tool_call_id: "call_1",
      });
    });

    void it("wrapAnthropic: system first, tool use, cache tokens", () => {
      const [first, second] = allNamed(
        "anthropic.messages.create",
        replay(corpus.wrap_anthropic_tools),
      );
      assert.deepStrictEqual(json(first, "gen_ai.input.messages"), [
        { role: "system", content: "Be brief" },
        { role: "user", content: "Weather in Paris?" },
      ]);
      const turn = toolCallTurn("toolu_1", { city: "Paris" }, "Let me check.");
      assert.deepStrictEqual(json(first, "gen_ai.output.messages"), [turn]);
      assert.deepStrictEqual(
        (json(second, "gen_ai.input.messages") as Json[]).slice(1),
        [turn, { role: "tool", content: "sunny", tool_call_id: "toolu_1" }],
      );
      assert.strictEqual(first.attributes["gen_ai.system"], "anthropic");
      assert.strictEqual(first.attributes["gen_ai.request.max_tokens"], 100);
      // Braintrust's prompt tokens already include cache reads and writes.
      assert.strictEqual(first.attributes["gen_ai.usage.input_tokens"], 37);
      assert.strictEqual(
        first.attributes["gen_ai.usage.cache_read.input_tokens"],
        5,
      );
      assert.strictEqual(
        first.attributes["gen_ai.usage.cache_write.input_tokens"],
        2,
      );
      assert.strictEqual(first.attributes["gen_ai.usage.output_tokens"], 10);
    });

    void it("a span flushed in parts is one span", () => {
      const spans = replay(corpus.split_flush);
      assert.strictEqual(spans.length, 1);
      assert.deepStrictEqual(json(spans[0], "lmnr.span.input"), "question");
      assert.deepStrictEqual(json(spans[0], "lmnr.span.output"), "answer");
      assert.strictEqual(
        spans[0].attributes["lmnr.association.properties.metadata.step"],
        2,
      );
    });

    void it("late feedback adds nothing; experiments are not recorded", () => {
      const spans = replay(corpus.feedback);
      assert.deepStrictEqual(
        spans.map((s) => s.name),
        ["answer"],
      );
      assert.deepStrictEqual(json(spans[0], "braintrust.scores"), {
        correct: 1,
      });
      assert.deepStrictEqual(replay(corpus.experiment), []);
    });
  });
}

void describe("Braintrust bridge fixtures (Python LangChain handler)", () => {
  beforeEach(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
    initLaminar({ bridges: [] });
  });

  after(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
  });

  void it("invocation params, LangChain messages, no handler metadata", () => {
    const spans = replay(PYTHON_ROWS.langchain_openai_tools);
    const [first, second] = allNamed("ChatOpenAI", spans);
    assert.strictEqual(first.attributes["gen_ai.request.model"], "gpt-4o-mini");
    assert.strictEqual(
      first.attributes["gen_ai.response.model"],
      "gpt-4o-mini-2024-07-18",
    );
    assert.strictEqual(first.attributes["gen_ai.request.temperature"], 0.1);
    assert.deepStrictEqual(json(first, "gen_ai.input.messages"), [
      { role: "user", content: "Weather in Paris?" },
    ]);
    assert.deepStrictEqual(json(second, "gen_ai.input.messages"), [
      { role: "user", content: "Weather in Paris?" },
      toolCallTurn("call_1", { city: "Paris" }),
      { role: "tool", content: "sunny", tool_call_id: "call_1" },
    ]);
    const tool = byName("get_weather", spans);
    assert.strictEqual(tool.attributes["lmnr.span.type"], "TOOL");
    assert.ok(
      !Object.keys(tool.attributes).some((k) =>
        k.startsWith("lmnr.association.properties.metadata"),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// live
// ---------------------------------------------------------------------------

void describe("Braintrust bridge (live)", () => {
  beforeEach(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
    laminarExporter.reset();
  });

  after(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
    await Promise.all(fakes.map((fake) => fake.close()));
  });

  for (const [mode, limit] of [
    ["direct", null],
    ["overflow", 2000],
  ] as const) {
    void it(`leaves Braintrust's traffic unchanged (${mode})`, async () => {
      const without = track(await newLogger(limit));
      await workload(without.logger);

      initLaminar();
      const withBridge = track(await newLogger(limit));
      await workload(withBridge.logger);

      const paths = without.fake.uploads().map((r) => r.path);
      assert.ok(paths.includes("/logs3"));
      assert.strictEqual(
        paths.includes("/logs3/overflow"),
        mode === "overflow",
      );
      assert.deepStrictEqual(
        normalizedUploads(withBridge.fake),
        normalizedUploads(without.fake),
      );
      assert.deepStrictEqual(
        lmSpans()
          .map((s) => s.name)
          .sort(),
        ["agent", "boom", "direct", "llm-call", "search"],
      );
      const boom = byName("boom");
      assert.ok(boom.events.some((e) => e.name === "exception"));
      assert.deepStrictEqual(json(boom, "lmnr.span.input"), {
        document: "x".repeat(4000),
      });
    });
  }

  void it("records spans with their tree, types, messages, tokens and metadata", async () => {
    initLaminar();
    const { logger } = track(await newLogger());
    const client = wrapOpenAI(
      new OpenAI({ apiKey: "x", fetch: openaiFetch as typeof fetch }),
    );
    await traced(
      async (span) => {
        span.log({ metadata: { session_id: "s-9", tenant: "acme" } });
        await client.chat.completions.create({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "Say hello" }],
        });
      },
      { name: "agent" },
    );
    await logger.flush();

    const agent = byName("agent");
    const llm = byName("Chat Completion");
    assert.strictEqual(parentId(llm), agent.spanContext().spanId);
    assert.strictEqual(
      agent.attributes["lmnr.association.properties.session_id"],
      "s-9",
    );
    assert.strictEqual(
      agent.attributes["lmnr.association.properties.metadata.tenant"],
      "acme",
    );
    assert.strictEqual(llm.attributes["lmnr.span.type"], "LLM");
    assert.deepStrictEqual(json(llm, "gen_ai.input.messages"), [
      { role: "user", content: "Say hello" },
    ]);
    assert.deepStrictEqual(json(llm, "gen_ai.output.messages"), [
      { role: "assistant", content: "It is sunny in Paris." },
    ]);
    assert.strictEqual(llm.attributes["gen_ai.usage.input_tokens"], 20);
    assert.strictEqual(llm.attributes["gen_ai.response.model"], undefined);
    assert.strictEqual(llm.attributes["gen_ai.request.model"], "gpt-4o-mini");
    assert.strictEqual(
      llm.attributes["lmnr.span.bridge.version"],
      BRAINTRUST_VERSION,
    );
    assert.deepStrictEqual(llm.attributes["lmnr.span.path"], [
      "agent",
      "Chat Completion",
    ]);
  });

  void it("nests a Braintrust trace under the Laminar span it started in", async () => {
    initLaminar();
    const { logger } = track(await newLogger());
    await observe({ name: "outer", sessionId: "laminar-session" }, async () => {
      await traced(
        async () => {
          await traced(async () => "found", { name: "lookup", type: "tool" });
        },
        { name: "agent" },
      );
    });
    await logger.flush();

    const outer = byName("outer");
    const agent = byName("agent");
    const lookup = byName("lookup");
    assert.strictEqual(parentId(agent), outer.spanContext().spanId);
    assert.strictEqual(
      agent.spanContext().traceId,
      outer.spanContext().traceId,
    );
    assert.strictEqual(
      lookup.spanContext().traceId,
      outer.spanContext().traceId,
    );
    assert.strictEqual(parentId(lookup), agent.spanContext().spanId);
    assert.deepStrictEqual(lookup.attributes["lmnr.span.path"], [
      "outer",
      "agent",
      "lookup",
    ]);
    // Laminar's association properties, from the context the span started in.
    assert.strictEqual(
      agent.attributes["lmnr.association.properties.session_id"],
      "laminar-session",
    );
  });

  // `@braintrust/otel` 2.x needs braintrust 4.x.
  void it("nests under Laminar spans in @braintrust/otel's compat mode", {
    skip: !BRAINTRUST_VERSION.startsWith("4."),
  }, async () => {
    initLaminar();
    const { fake, logger } = track(await newLogger());
    setupOtelCompat();
    try {
      await observe({ name: "outer" }, async () => {
        await traced(
          async () => {
            await traced(async () => "found", { name: "lookup", type: "tool" });
          },
          { name: "agent" },
        );
      });
      await logger.flush();
    } finally {
      resetOtelCompat();
    }

    const outer = byName("outer");
    const agent = byName("agent");
    assert.strictEqual(
      agent.spanContext().traceId,
      outer.spanContext().traceId,
    );
    assert.strictEqual(parentId(agent), outer.spanContext().spanId);
    assert.deepStrictEqual(byName("lookup").attributes["lmnr.span.path"], [
      "outer",
      "agent",
      "lookup",
    ]);
    // Braintrust itself took the Laminar span as the parent.
    const row = fake
      .rows()
      .find((r) => r.span_attributes?.name === "agent") as Json;
    assert.deepStrictEqual(row.span_parents, [outer.spanContext().spanId]);
    assert.strictEqual(row.root_span_id, outer.spanContext().traceId);
  });

  void it("records what Braintrust's masking function left", async () => {
    initLaminar();
    const { fake, logger } = track(await newLogger());
    // Braintrust calls it with each field (`input`, `metrics`, ...).
    setMaskingFunction((value: unknown) =>
      JSON.parse(JSON.stringify(value).split("sk-secret").join("<masked>")),
    );
    try {
      await traced(
        async (span) => {
          span.log({ input: { key: "sk-secret" }, output: "ok" });
        },
        { name: "masked" },
      );
      await logger.flush();
    } finally {
      setMaskingFunction(null);
    }
    assert.deepStrictEqual(json(byName("masked"), "lmnr.span.input"), {
      key: "<masked>",
    });
    const uploaded = JSON.stringify(fake.rows());
    assert.ok(uploaded.includes("<masked>"));
    assert.ok(!uploaded.includes("sk-secret"));
  });

  void it("records a span flushed in parts once, and no late feedback", async () => {
    initLaminar();
    const { logger } = track(await newLogger());
    const span = logger.startSpan({ name: "long", event: { input: "q" } });
    await logger.flush();
    assert.deepStrictEqual(lmSpans(), []);
    span.log({ output: "a" });
    span.end();
    await logger.flush();
    logger.logFeedback({ id: span.id, scores: { correct: 1 } });
    await logger.flush();
    const spans = lmSpans();
    assert.deepStrictEqual(
      spans.map((s) => s.name),
      ["long"],
    );
    assert.deepStrictEqual(json(spans[0], "lmnr.span.input"), "q");
    assert.deepStrictEqual(json(spans[0], "lmnr.span.output"), "a");
  });

  void it("does not record experiments", async () => {
    initLaminar();
    const { fake } = track(await newLogger());
    const experiment = init({
      project: "p",
      experiment: "e",
      apiKey: "sk-test",
      appUrl: fake.url,
      forceLogin: true,
      setCurrent: false,
    });
    experiment.traced(
      (span) => {
        span.log({ input: 1, output: 2, scores: { exact: 1 } });
      },
      { name: "eval-task" },
    );
    await experiment.flush();
    // Uploaded through the background logger's connection, which may still
    // be an earlier test's fake.
    assert.ok(
      fakes.some((f) =>
        f.rows().some((r) => r.span_attributes?.name === "eval-task"),
      ),
    );
    assert.deepStrictEqual(lmSpans(), []);
  });

  void it("records spans that never ended as incomplete at shutdown", async () => {
    initLaminar();
    const { logger } = track(await newLogger());
    const agent = startSpan({ name: "agent", event: { input: "plan" } });
    const lookup = agent.startSpan({ name: "lookup", type: "tool" });
    lookup.end();
    agent.startSpan({ name: "stuck", type: "tool" });
    await logger.flush();
    assert.deepStrictEqual(
      lmSpans().map((s) => s.name),
      ["lookup"],
    );

    await Laminar.shutdown();
    const spans = lmSpans();
    assert.deepStrictEqual(
      spans.map((s) => s.name),
      ["lookup", "stuck", "agent"],
      "children end before their parents",
    );
    const incomplete = "braintrust.span.incomplete";
    assert.strictEqual(
      byName("lookup", spans).attributes[incomplete],
      undefined,
    );
    assert.strictEqual(byName("stuck", spans).attributes[incomplete], true);
    assert.strictEqual(byName("agent", spans).attributes[incomplete], true);
    assert.strictEqual(
      parentId(byName("stuck", spans)),
      byName("agent", spans).spanContext().spanId,
    );

    // The spans end after the bridge was uninstalled: nothing more.
    agent.end();
    await logger.flush();
    assert.strictEqual(lmSpans().length, 3);
  });

  void it("flushes Braintrust's queued rows at shutdown", async () => {
    initLaminar();
    const { fake } = track(await newLogger());
    const agent = startSpan({ name: "agent", event: { input: "plan" } });
    agent.startSpan({ name: "lookup", type: "tool" }).end();
    agent.end();
    // Still in Braintrust's queue (`BRAINTRUST_FLUSH_DELAY_MS` is raised).
    assert.deepStrictEqual(lmSpans(), []);

    await Laminar.shutdown();
    assert.deepStrictEqual(
      lmSpans()
        .map((s) => s.name)
        .sort(),
      ["agent", "lookup"],
    );
    assert.strictEqual(
      byName("agent").attributes["braintrust.span.incomplete"],
      undefined,
    );
    assert.ok(fake.uploads().some((r) => r.path === "/logs3"));
  });

  void it("flushes Braintrust's queued rows on Laminar.flush()", async () => {
    initLaminar();
    const { fake } = track(await newLogger());
    const agent = startSpan({ name: "agent", event: { input: "plan" } });
    agent.startSpan({ name: "lookup", type: "tool" }).end();
    const open = agent.startSpan({ name: "open", type: "tool" });
    agent.end();
    // Still in Braintrust's queue (`BRAINTRUST_FLUSH_DELAY_MS` is raised).
    assert.deepStrictEqual(lmSpans(), []);

    await Laminar.flush();
    assert.deepStrictEqual(
      lmSpans()
        .map((s) => s.name)
        .sort(),
      ["agent", "lookup"],
      "a span that hasn't ended stays open",
    );
    assert.ok(fake.uploads().some((r) => r.path === "/logs3"));

    open.end();
    await Laminar.flush();
    assert.strictEqual(
      byName("open").attributes["braintrust.span.incomplete"],
      undefined,
    );
  });

  void it("flushes a noExitFlush logger on Laminar.flush()", async () => {
    initLaminar();
    const { logger } = track(await newLogger());
    // What `noExitFlush` leaves on the background logger: serverless and
    // edge apps, the ones that most need `Laminar.flush()`, often set it.
    const state = (globalThis as unknown as Record<symbol, any>)[stateKey()];
    const background = state.httpLogger();
    const registered = background.exitFlushRegistered;
    background.exitFlushRegistered = false;
    try {
      logger.startSpan({ name: "queued", event: { input: "q" } }).end();
      assert.deepStrictEqual(lmSpans(), []);
      await Laminar.flush();
      assert.deepStrictEqual(
        lmSpans().map((s) => s.name),
        ["queued"],
      );
    } finally {
      background.exitFlushRegistered = registered;
    }
  });

  void it("restores Braintrust's logger and state slot on shutdown", async () => {
    const { logger } = track(await newLogger());
    const global = globalThis as unknown as Record<symbol, any>;
    const key = stateKey();
    const state = global[key];
    const proto = Object.getPrototypeOf(state.httpLogger());
    const originals = [proto.log, proto.unwrapLazyValues];

    initLaminar();
    assert.notStrictEqual(proto.log, originals[0]);
    assert.notStrictEqual(proto.unwrapLazyValues, originals[1]);
    await Laminar.shutdown();
    assert.deepStrictEqual([proto.log, proto.unwrapLazyValues], originals);
    assert.strictEqual(global[key], state);
    const slot = Object.getOwnPropertyDescriptor(global, key);
    assert.strictEqual(slot?.value, state);
    assert.strictEqual(slot?.writable, true);

    // Still works, and nothing reaches Laminar.
    traced(() => undefined, { name: "after" });
    await logger.flush();
    assert.deepStrictEqual(lmSpans(), []);
  });

  void it("never breaks Braintrust when the recorder fails", async () => {
    initLaminar();
    const { fake, logger } = track(await newLogger());
    const original = BraintrustSpanRecorder.prototype.onRows;
    BraintrustSpanRecorder.prototype.onRows = () => {
      throw new Error("recorder failure");
    };
    try {
      traced(() => undefined, { name: "still-logged" });
      await logger.flush();
    } finally {
      BraintrustSpanRecorder.prototype.onRows = original;
    }
    assert.ok(
      fake.rows().some((r) => r.span_attributes?.name === "still-logged"),
    );
  });
});

// ---------------------------------------------------------------------------
// process exit
// ---------------------------------------------------------------------------

void describe("Braintrust bridge process exit", () => {
  // `exit-child.ts`: an agent whose `stuck` tool never ends, then an exit.
  const runChild = (
    mode: string,
    signal?: NodeJS.Signals,
  ): Promise<{ lines: string[]; code: number | null; signal: string | null }> =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          join(__dirname, "braintrust-bridge/exit-child.ts"),
          mode,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      let output = "";
      let signaled = false;
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        if (signal && !signaled && output.includes("ready\n")) {
          signaled = true;
          child.kill(signal);
        }
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.on("error", reject);
      child.on("close", (code, exitSignal) => {
        clearTimeout(timer);
        resolve({
          lines: output.split("\n").filter((l) => l.startsWith("exported")),
          code,
          signal: exitSignal,
        });
      });
    });

  // `lookup` ended, but Braintrust hadn't flushed its rows yet.
  const expected = [
    "exported lookup false",
    "exported stuck true",
    "exported agent true",
  ];

  void it("flushes Braintrust, then records open spans when the event loop empties", async () => {
    const { lines, code } = await runChild("beforeExit");
    assert.deepStrictEqual(lines, expected);
    assert.strictEqual(code, 0);
  });

  void it("does the same on SIGINT, then exits by the signal", async () => {
    const result = await runChild("signal", "SIGINT");
    assert.deepStrictEqual(result.lines, expected);
    assert.strictEqual(result.signal, "SIGINT");
  });

  void it("exports spans Braintrust's exit flush finished when none is left open", async () => {
    const { lines, code } = await runChild("completed");
    assert.deepStrictEqual(lines.sort(), [
      "exported agent false",
      "exported lookup false",
    ]);
    assert.strictEqual(code, 0);
  });

  void it("exits on SIGINT with another bridge's exit hooks installed too", async () => {
    const result = await runChild("two-bridges", "SIGINT");
    assert.deepStrictEqual(result.lines, expected);
    assert.strictEqual(result.signal, "SIGINT");
  });
});

// ---------------------------------------------------------------------------
// initialize
// ---------------------------------------------------------------------------

void describe("Braintrust bridge initialize", () => {
  after(async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
  });

  void it("disables the conflicting instrumentations and leaves the global context alone", async () => {
    if (Laminar.initialized()) await Laminar.shutdown();
    initLaminar();
    const conflicts = new BraintrustBridge().conflictingInstrumentations;
    assert.deepStrictEqual(_configuration?.disabledInstrumentations, conflicts);
    assert.ok(conflicts.includes("OpenAI"));
    assert.ok(conflicts.includes("claudeAgentSDK"));
    assert.ok(!conflicts.includes("piDurable"));
    assert.strictEqual(
      (LaminarContextManager as any)._inheritGlobalContext,
      false,
    );
    await Laminar.shutdown();

    initLaminar({ instrumentModules: {} });
    assert.strictEqual(_configuration?.disabledInstrumentations, undefined);
    await Laminar.shutdown();
  });
});
