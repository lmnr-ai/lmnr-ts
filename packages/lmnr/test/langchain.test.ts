import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, afterEach, beforeEach, describe, it } from "node:test";

import { ChatAnthropic } from "@langchain/anthropic";
import * as CallbackManagerModule from "@langchain/core/callbacks/manager";
import { Document } from "@langchain/core/documents";
import * as ChatModelsModule from "@langchain/core/language_models/chat_models";
import * as LlmsModule from "@langchain/core/language_models/llms";
import { AIMessage } from "@langchain/core/messages";
import { BaseRetriever } from "@langchain/core/retrievers";
import { RunnableLambda, RunnableSequence } from "@langchain/core/runnables";
import * as SingletonsModule from "@langchain/core/singletons";
import { tool } from "@langchain/core/tools";
import { FakeListChatModel, FakeLLM } from "@langchain/core/utils/testing";
import * as LanggraphModule from "@langchain/langgraph";
import {
  Annotation,
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, ReadableSpan } from "@opentelemetry/sdk-trace";
import OpenAI from "openai";
import { z } from "zod";

import { observe } from "../src/decorators";
import { Laminar } from "../src/laminar";
import {
  _resetConfiguration,
  initializeTracing,
} from "../src/opentelemetry-lib/configuration";
import {
  _setPackageVersionForTests,
  getPackageVersion,
} from "../src/opentelemetry-lib/instrumentation/shared/package-version";
import {
  resetInstrumentOptions,
  setInstrumentOptions,
} from "../src/opentelemetry-lib/tracing/instrument-options";

// @langchain/anthropic depends on its own copy of the Anthropic SDK, and
// that copy is the one that has to be instrumented
const Anthropic = createRequire(require.resolve("@langchain/anthropic"))(
  "@anthropic-ai/sdk",
);

const SESSION_ID = "lmnr.association.properties.session_id";
const USER_ID = "lmnr.association.properties.user_id";
const TAGS = "lmnr.association.properties.tags";

const LANGCHAIN_MODULES = {
  callbackManagerModule: CallbackManagerModule,
  singletonsModule: SingletonsModule,
  chatModelsModule: ChatModelsModule,
  llmsModule: LlmsModule,
  langgraphModule: LanggraphModule,
};

const CHAT_COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "gpt-4o-mini-2024-07-18",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Hello from OpenAI" },
      finish_reason: "stop",
    },
  ],
  usage: {
    prompt_tokens: 7,
    completion_tokens: 4,
    total_tokens: 11,
    completion_tokens_details: { reasoning_tokens: 2 },
  },
};

const CHAT_CHUNKS = [
  {
    id: "chatcmpl-2",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o-mini-2024-07-18",
    choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }],
  },
  {
    id: "chatcmpl-2",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o-mini-2024-07-18",
    choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }],
  },
  {
    id: "chatcmpl-2",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o-mini-2024-07-18",
    choices: [],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  },
];

const ANTHROPIC_MESSAGE = {
  id: "msg_01",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5-20250929",
  content: [{ type: "text", text: "Hello from Anthropic" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 9, output_tokens: 3 },
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const chatSse = (chunks: unknown[]) =>
  new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") +
      "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

let openaiResponse: (body: any) => Response;
let openaiCalls: any[] = [];

const openaiFetch = async (_url: any, init: any) => {
  const body = JSON.parse(init.body);
  openaiCalls.push(body);
  return openaiResponse(body);
};

const anthropicFetch = async () => jsonResponse(ANTHROPIC_MESSAGE);

const chatOpenAI = (fields: Record<string, any> = {}) =>
  new ChatOpenAI({
    model: "gpt-4o-mini",
    apiKey: "test-key",
    maxRetries: 0,
    configuration: { fetch: openaiFetch },
    ...fields,
  });

// Reports itself as an OpenAI model, so its calls are handed off, but never
// calls the OpenAI SDK, so no provider span records them
class HandoffWithoutProvider extends FakeListChatModel {
  _llmType() {
    return "openai";
  }
}

class FailingHandoffWithoutProvider extends HandoffWithoutProvider {
  async _generate(): Promise<never> {
    throw new Error("provider down");
  }
}

class StubRetriever extends BaseRetriever {
  lc_namespace = ["test"];

  async _getRelevantDocuments(query: string): Promise<Document[]> {
    return [
      new Document({ pageContent: `About ${query}`, metadata: { id: 1 } }),
    ];
  }
}

const parentOf = (
  span: ReadableSpan,
  spans: ReadableSpan[],
): ReadableSpan | undefined => {
  const parentId =
    (span as any).parentSpanContext?.spanId ?? (span as any).parentSpanId;
  return spans.find((s) => s.spanContext().spanId === parentId);
};

const findSpan = (spans: ReadableSpan[], name: string): ReadableSpan => {
  const span = spans.find((s) => s.name === name);
  assert.ok(
    span,
    `no span named ${name} in ${spans.map((s) => s.name).join(", ")}`,
  );
  return span;
};

void describe("LangChain instrumentation", () => {
  const exporter = new InMemorySpanExporter();

  const reinitialize = ({
    traceContent = true,
    langchain = LANGCHAIN_MODULES as any,
    providers = { OpenAI, anthropic: Anthropic } as Record<string, any>,
  } = {}) => {
    _resetConfiguration();
    initializeTracing({
      exporter,
      disableBatch: true,
      traceContent,
      instrumentModules: { ...providers, langchain },
    });
  };

  void beforeEach(() => {
    Object.defineProperty(Laminar, "isInitialized", {
      value: true,
      writable: true,
    });
    openaiCalls = [];
    openaiResponse = (body) =>
      body.stream ? chatSse(CHAT_CHUNKS) : jsonResponse(CHAT_COMPLETION);
    reinitialize();
  });

  void afterEach(() => {
    exporter.reset();
    resetInstrumentOptions();
  });

  void after(async () => {
    await exporter.shutdown();
  });

  void it("records a chain with its steps and LLM call", async () => {
    const model = new FakeListChatModel({ responses: ["Hi there"] });
    const chain = RunnableLambda.from((question: string) => [
      { role: "user", content: question },
    ]).pipe(model);

    const result = await chain.invoke("Hello?");
    assert.strictEqual(result.content, "Hi there");

    const spans = exporter.getFinishedSpans();
    // The nested lambda is glue and gets no span
    assert.strictEqual(spans.length, 2);
    const root = findSpan(spans, "RunnableSequence.workflow");
    const llm = findSpan(spans, "FakeListChatModel.chat");

    assert.strictEqual(parentOf(root, spans), undefined);
    assert.strictEqual(parentOf(llm, spans), root);
    assert.strictEqual(root.spanContext().traceId, llm.spanContext().traceId);

    assert.strictEqual(
      root.attributes["gen_ai.operation.name"],
      "invoke_agent",
    );
    assert.strictEqual(
      root.attributes["gen_ai.agent.name"],
      "RunnableSequence",
    );
    // LangChain wraps the bare input as `{input: ...}`, which is not a
    // known-small state key
    assert.strictEqual(root.attributes["lmnr.span.input"], undefined);

    assert.strictEqual(llm.attributes["lmnr.span.type"], "LLM");
    assert.strictEqual(llm.attributes["gen_ai.operation.name"], "chat");
    // LangChain's `ls_provider`, as LangSmith records it: a model without a
    // provider of its own gets its class name
    assert.strictEqual(llm.attributes["gen_ai.system"], "FakeListChatModel");
    const input = JSON.parse(llm.attributes["gen_ai.input.messages"] as string);
    assert.deepStrictEqual(input.at(-1).role, "user");
    assert.ok(JSON.stringify(input).includes("Hello?"));
    const output = JSON.parse(
      llm.attributes["gen_ai.output.messages"] as string,
    );
    assert.ok(JSON.stringify(output).includes("Hi there"));
  });

  void it("records a text completion LLM", async () => {
    const llm = new FakeLLM({ response: "Paris" });
    assert.strictEqual(await llm.invoke("Capital of France?"), "Paris");

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].name, "FakeLLM.completion");
    assert.strictEqual(spans[0].attributes["lmnr.span.type"], "LLM");
    assert.strictEqual(
      spans[0].attributes["gen_ai.operation.name"],
      "text_completion",
    );
  });

  void it("prefers an explicit run name over the constructor name", async () => {
    // A named sequence serializes its name into `kwargs.name`
    const chain = RunnableSequence.from(
      [
        RunnableLambda.from((x: string) => `${x}a`),
        RunnableLambda.from((x: string) => `${x}b`),
      ],
      "ctor_name",
    );
    await chain.withConfig({ runName: "run_override" }).invoke("x");
    await chain.invoke("y");

    const roots = exporter
      .getFinishedSpans()
      .filter((span) => span.name.endsWith(".workflow"))
      .map((span) => span.name);
    assert.deepStrictEqual(roots, [
      "run_override.workflow",
      "ctor_name.workflow",
    ]);
  });

  void it("nests spans created inside a runnable under its run", async () => {
    const chain = RunnableLambda.from(async (x: string) =>
      observe({ name: "inner" }, async () => `${x}!`),
    ).pipe(RunnableLambda.from((x: string) => x.toUpperCase()));

    assert.strictEqual(await chain.invoke("hi"), "HI!");

    const spans = exporter.getFinishedSpans();
    const inner = findSpan(spans, "inner");
    // The lambdas are glue: the span nests under their parent
    assert.deepStrictEqual(spans.map((s) => s.name).sort(), [
      "RunnableSequence.workflow",
      "inner",
    ]);
    assert.strictEqual(
      parentOf(inner, spans),
      findSpan(spans, "RunnableSequence.workflow"),
    );
    assert.deepStrictEqual(inner.attributes["lmnr.span.path"], [
      "RunnableSequence.workflow",
      "inner",
    ]);
  });

  void it("skips nested sequences and lambdas unless they are named", async () => {
    const model = new FakeListChatModel({ responses: ["ok"] });
    const inner = RunnableLambda.from((x: string) => x).pipe(
      RunnableLambda.from(async (x: string) =>
        observe({ name: "inner" }, async () => x.toUpperCase()),
      ),
    );
    const chain = inner
      .pipe(
        RunnableLambda.from((x: string) => [
          { role: "user", content: x },
        ]).withConfig({ runName: "to_messages" }),
      )
      .pipe(model);

    for await (const _ of await chain.stream("hi")) {
      // drain
    }
    await chain.batch(["a", "b"]);

    const spans = exporter.getFinishedSpans();
    const roots = spans.filter((s) => s.name === "RunnableSequence.workflow");
    assert.strictEqual(roots.length, 3);
    assert.deepStrictEqual(
      spans
        .filter((s) => !roots.includes(s))
        .map((s) => s.name)
        .sort(),
      [
        "FakeListChatModel.chat",
        "FakeListChatModel.chat",
        "FakeListChatModel.chat",
        "execute_task to_messages",
        "execute_task to_messages",
        "execute_task to_messages",
        "inner",
        "inner",
        "inner",
      ],
    );
    // Children of skipped runs parent to the nearest recorded ancestor
    for (const span of spans) {
      if (!roots.includes(span)) {
        assert.ok(roots.includes(parentOf(span, spans)!), span.name);
      }
    }
  });

  void it("nests the chain under an enclosing observe span", async () => {
    const model = new FakeListChatModel({ responses: ["ok"] });
    await observe({ name: "outer" }, () => model.invoke("hi"));

    const spans = exporter.getFinishedSpans();
    const outer = findSpan(spans, "outer");
    const llm = findSpan(spans, "FakeListChatModel.chat");
    assert.strictEqual(parentOf(llm, spans), outer);
  });

  void it("records tools and retrievers", async () => {
    const weather = tool(async ({ city }) => `Sunny in ${city}`, {
      name: "get_weather",
      description: "Look up the weather",
      schema: z.object({ city: z.string() }),
    });
    const retriever = new StubRetriever();

    const chain = RunnableLambda.from(async (city: string) => {
      const docs = await retriever.invoke(city);
      return weather.invoke({ city: docs[0].pageContent });
    });
    assert.strictEqual(await chain.invoke("Paris"), "Sunny in About Paris");

    const spans = exporter.getFinishedSpans();
    const root = findSpan(spans, "RunnableLambda.workflow");
    const toolSpan = findSpan(spans, "execute_tool get_weather");
    const retrieverSpan = findSpan(spans, "vector_db_retrieve StubRetriever");

    assert.strictEqual(parentOf(toolSpan, spans), root);
    assert.strictEqual(parentOf(retrieverSpan, spans), root);
    assert.strictEqual(toolSpan.attributes["lmnr.span.type"], "TOOL");
    assert.strictEqual(toolSpan.attributes["gen_ai.tool.name"], "get_weather");
    assert.deepStrictEqual(
      JSON.parse(toolSpan.attributes["lmnr.span.input"] as string),
      { city: "About Paris" },
    );
    assert.ok(
      (toolSpan.attributes["lmnr.span.output"] as string).includes(
        "Sunny in About Paris",
      ),
    );
    assert.strictEqual(
      retrieverSpan.attributes["gen_ai.operation.name"],
      "vector_db_retrieve",
    );
    assert.ok(
      (retrieverSpan.attributes["lmnr.span.output"] as string).includes(
        "About Paris",
      ),
    );
  });

  void it("marks failed runs as errors", async () => {
    const chain = RunnableLambda.from((x: string) => x).pipe(
      RunnableLambda.from(() => {
        throw new TypeError("boom");
      }),
    );
    await assert.rejects(chain.invoke("x"), /boom/);

    const spans = exporter.getFinishedSpans();
    // The failing lambda is glue; its error surfaces on the root
    assert.strictEqual(spans.length, 1);
    const root = findSpan(spans, "RunnableSequence.workflow");
    assert.strictEqual(root.status.code, SpanStatusCode.ERROR);
    assert.strictEqual(root.attributes["error.type"], "TypeError");
    assert.strictEqual(root.status.message, "boom");
  });

  void it("omits content when traceContent is off", async () => {
    reinitialize({ traceContent: false });
    const model = new FakeListChatModel({ responses: ["secret answer"] });
    await RunnableLambda.from((x: string) => x)
      .pipe(model)
      .invoke("secret question");

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 2);
    for (const span of spans) {
      const serialized = JSON.stringify(span.attributes);
      assert.ok(!serialized.includes("secret"), `${span.name} leaks content`);
    }
    const llm = findSpan(spans, "FakeListChatModel.chat");
    assert.strictEqual(llm.attributes["gen_ai.input.messages"], undefined);
    assert.strictEqual(llm.attributes["gen_ai.output.messages"], undefined);
  });

  void it("hands ChatOpenAI calls off to the OpenAI instrumentation", async () => {
    const result = await RunnableLambda.from((x: string) => x)
      .pipe(chatOpenAI())
      .invoke("Hi");
    assert.strictEqual(result.content, "Hello from OpenAI");
    assert.strictEqual(openaiCalls.length, 1);

    const spans = exporter.getFinishedSpans();
    const llmSpans = spans.filter(
      (s) => s.attributes["lmnr.span.type"] === "LLM",
    );
    assert.strictEqual(llmSpans.length, 1);
    const llm = llmSpans[0];
    assert.strictEqual(llm.name, "openai.chat");
    assert.strictEqual(
      parentOf(llm, spans),
      findSpan(spans, "RunnableSequence.workflow"),
    );
    assert.strictEqual(llm.attributes["gen_ai.usage.input_tokens"], 7);
    assert.ok(!spans.some((s) => s.name === "ChatOpenAI.chat"));
  });

  void it("hands streamed ChatOpenAI calls off", async () => {
    const chunks: string[] = [];
    for await (const chunk of await chatOpenAI().stream("Hi")) {
      chunks.push(chunk.content as string);
    }
    assert.strictEqual(chunks.join(""), "Hello");
    assert.strictEqual(openaiCalls[0].stream, true);

    const spans = exporter.getFinishedSpans();
    const llmSpans = spans.filter(
      (s) => s.attributes["lmnr.span.type"] === "LLM",
    );
    assert.strictEqual(llmSpans.length, 1);
    assert.strictEqual(llmSpans[0].name, "openai.chat");
  });

  void it("hands ChatAnthropic calls off to the Anthropic instrumentation", async () => {
    const model = new ChatAnthropic({
      model: "claude-sonnet-4-5",
      apiKey: "test-key",
      maxRetries: 0,
      clientOptions: { fetch: anthropicFetch },
    });
    const result = await model.invoke("Hi");
    assert.strictEqual(result.content, "Hello from Anthropic");

    const spans = exporter.getFinishedSpans();
    const llmSpans = spans.filter(
      (s) => s.attributes["lmnr.span.type"] === "LLM",
    );
    assert.strictEqual(llmSpans.length, 1);
    assert.strictEqual(llmSpans[0].name, "anthropic.chat");
    assert.strictEqual(llmSpans[0].attributes["gen_ai.usage.output_tokens"], 3);
  });

  void it("records a handed-off call that no provider span recorded", async () => {
    const model = new HandoffWithoutProvider({ responses: ["Fallback"] });
    await RunnableLambda.from((x: string) => x)
      .pipe(model)
      .invoke("Hi");

    const spans = exporter.getFinishedSpans();
    const llmSpans = spans.filter(
      (s) => s.attributes["lmnr.span.type"] === "LLM",
    );
    assert.strictEqual(llmSpans.length, 1);
    const llm = llmSpans[0];
    assert.strictEqual(llm.name, "HandoffWithoutProvider.chat");
    assert.strictEqual(
      parentOf(llm, spans),
      findSpan(spans, "RunnableSequence.workflow"),
    );
    assert.ok(
      (llm.attributes["gen_ai.output.messages"] as string).includes("Fallback"),
    );
    assert.ok(
      (llm.attributes["gen_ai.input.messages"] as string).includes("Hi"),
    );
  });

  void it("records a failed handed-off call that no provider span recorded", async () => {
    const model = new FailingHandoffWithoutProvider({ responses: ["x"] });
    await assert.rejects(model.invoke("Hi"), /provider down/);

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].name, "FailingHandoffWithoutProvider.chat");
    assert.strictEqual(spans[0].status.code, SpanStatusCode.ERROR);
  });

  void it("does not record a handed-off call twice when the provider fails", async () => {
    openaiResponse = () =>
      jsonResponse({ error: { message: "bad", type: "invalid" } }, 400);
    await assert.rejects(chatOpenAI().invoke("Hi"));

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].name, "openai.chat");
    assert.strictEqual(spans[0].status.code, SpanStatusCode.ERROR);
  });

  void it("takes the @langchain/core version from model metadata when it can't be resolved", async (t) => {
    const resolved = getPackageVersion("@langchain/core");
    assert.ok(resolved);
    // As in a bundled app: no require hook ran, no package.json on disk
    _setPackageVersionForTests("@langchain/core", undefined);
    t.after(() => _setPackageVersionForTests("@langchain/core", resolved));

    await RunnableLambda.from((x: string) => x)
      .withConfig({ runName: "prepare" })
      .pipe(new FakeListChatModel({ responses: ["Hi"] }))
      .invoke("Hi");

    const versionOf = (name: string) =>
      findSpan(exporter.getFinishedSpans(), name).attributes[
        "lmnr.span.instrumentation_scope.version"
      ];
    // Ended before any model ran
    assert.strictEqual(versionOf("execute_task prepare"), undefined);
    // Started after the model's metadata was seen
    assert.strictEqual(versionOf("FakeListChatModel.chat"), resolved);
    // Started before it, but still open
    assert.strictEqual(versionOf("RunnableSequence.workflow"), resolved);
  });

  void it("takes the @langchain/core version from a handed-off model's metadata", async (t) => {
    const resolved = getPackageVersion("@langchain/core");
    _setPackageVersionForTests("@langchain/core", undefined);
    t.after(() => _setPackageVersionForTests("@langchain/core", resolved));

    await RunnableLambda.from((x: string) => x)
      .pipe(chatOpenAI())
      .invoke("Hi");

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(
      findSpan(spans, "RunnableSequence.workflow").attributes[
        "lmnr.span.instrumentation_scope.version"
      ],
      resolved,
    );
    assert.strictEqual(
      findSpan(spans, "openai.chat").attributes[
        "lmnr.span.instrumentation_scope.name"
      ],
      "openai",
    );
  });

  void it("records other models itself and suppresses provider spans", async () => {
    // Not a handoff type, though it calls the instrumented OpenAI client
    class CustomChat extends ChatOpenAI {
      _llmType() {
        return "custom";
      }
    }
    const model = new CustomChat({
      model: "gpt-4o-mini",
      apiKey: "test-key",
      maxRetries: 0,
      configuration: { fetch: openaiFetch },
    });
    await model.invoke("Hi");
    assert.strictEqual(openaiCalls.length, 1);

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].name, "CustomChat.chat");
    assert.strictEqual(spans[0].attributes["lmnr.span.type"], "LLM");
    assert.strictEqual(spans[0].attributes["gen_ai.usage.output_tokens"], 4);
    // `completion_tokens_details.reasoning_tokens` →
    // `usage_metadata.output_token_details.reasoning`
    assert.strictEqual(
      spans[0].attributes["gen_ai.usage.reasoning.output_tokens"],
      2,
    );
  });

  void it("records the LangGraph topology and thread id", async () => {
    const State = Annotation.Root({ value: Annotation<string> });
    const graph = new StateGraph(State)
      .addNode("first", (state) => ({ value: `${state.value}1` }))
      .addNode("second", async (state) => {
        await observe({ name: "in_node" }, async () => undefined);
        return { value: `${state.value}2` };
      })
      .addEdge(START, "first")
      .addConditionalEdges("first", () => "second", ["second", END])
      .addEdge("second", END)
      .compile();

    const result = await graph.invoke(
      { value: "" },
      { configurable: { thread_id: "thread-1" } },
    );
    assert.strictEqual(result.value, "12");

    const spans = exporter.getFinishedSpans();
    const roots = spans.filter((s) => parentOf(s, spans) === undefined);
    assert.strictEqual(roots.length, 1);
    const root = roots[0];
    assert.strictEqual(root.name, "LangGraph.workflow");
    assert.strictEqual(root.attributes["gen_ai.conversation.id"], "thread-1");

    const nodes = JSON.parse(
      root.attributes["lmnr.association.properties.langgraph.nodes"] as string,
    );
    assert.deepStrictEqual(nodes.map((n: any) => n.id).sort(), [
      "__end__",
      "__start__",
      "first",
      "second",
    ]);
    const edges = JSON.parse(
      root.attributes["lmnr.association.properties.langgraph.edges"] as string,
    );
    assert.ok(
      edges.some(
        (e: any) =>
          e.source === "__start__" && e.target === "first" && !e.conditional,
      ),
    );
    assert.ok(
      edges.some(
        (e: any) =>
          e.source === "first" && e.target === "second" && e.conditional,
      ),
    );

    // Only the graph's own run carries the topology
    const withTopology = spans.filter(
      (s) => s.attributes["lmnr.association.properties.langgraph.nodes"],
    );
    assert.deepStrictEqual(withTopology, [root]);

    const second = findSpan(spans, "execute_task second");
    assert.strictEqual(parentOf(second, spans), root);
    assert.strictEqual(parentOf(findSpan(spans, "in_node"), spans), second);
  });

  void it("makes the LangGraph thread the session", async () => {
    // A thread is a conversation: each invocation is a trace, and LangSmith
    // groups them into a thread, as the LangSmith bridge does
    const model = chatOpenAI();
    const State = Annotation.Root({ value: Annotation<string> });
    const graph = new StateGraph(State)
      .addNode("call_model", async (state) => {
        await observe({ name: "in_node" }, async () => undefined);
        const reply = await model.invoke(state.value);
        return { value: reply.content as string };
      })
      .addEdge(START, "call_model")
      .addEdge("call_model", END)
      .compile();

    for (let i = 0; i < 2; i++) {
      await graph.invoke(
        { value: "Hi" },
        { configurable: { thread_id: "thread-1" } },
      );
    }

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(
      new Set(spans.map((s) => s.spanContext().traceId)).size,
      2,
    );
    // Provider and observe spans under the graph join the session too
    assert.deepStrictEqual([...new Set(spans.map((s) => s.name))].sort(), [
      "LangGraph.workflow",
      "execute_task call_model",
      "in_node",
      "openai.chat",
    ]);
    assert.deepStrictEqual(
      new Set(spans.map((s) => s.attributes[SESSION_ID])),
      new Set(["thread-1"]),
    );
  });

  for (const key of ["session_id", "thread_id", "conversation_id"]) {
    void it(`makes ${key} metadata the session`, async () => {
      const chain = RunnableLambda.from((x: string) => x)
        .withConfig({ runName: "step" })
        .pipe(RunnableLambda.from((x: string) => x));
      await chain.invoke("hi", { metadata: { [key]: "thread-1" } });

      const spans = exporter.getFinishedSpans();
      assert.deepStrictEqual(spans.map((s) => s.name).sort(), [
        "RunnableSequence.workflow",
        "execute_task step",
      ]);
      for (const span of spans) {
        assert.strictEqual(span.attributes[SESSION_ID], "thread-1");
      }
    });
  }

  void it("reads LangSmith's thread keys in order", async () => {
    await RunnableLambda.from((x: string) => x).invoke("hi", {
      metadata: { conversation_id: "c", thread_id: "t", session_id: "s" },
    });

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].attributes[SESSION_ID], "s");
  });

  void it("keeps an enclosing session over the thread", async () => {
    const model = new FakeListChatModel({ responses: ["ok"] });
    await observe({ name: "outer", sessionId: "outer-session" }, () =>
      model.invoke("hi", { metadata: { thread_id: "thread-1" } }),
    );

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 2);
    for (const span of spans) {
      assert.strictEqual(span.attributes[SESSION_ID], "outer-session");
    }
  });

  void it("sets no session without a thread", async () => {
    await RunnableLambda.from((x: string) => x).invoke("hi");

    const spans = exporter.getFinishedSpans();
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].attributes[SESSION_ID], undefined);
  });

  void it("puts a nested glue run's thread on the context its body runs in", async () => {
    // The unnamed lambda is glue (no span), and brings the thread itself
    const outer = RunnableLambda.from(async (x: string, config: any) =>
      RunnableLambda.from((y: string) =>
        observe({ name: "inner" }, async () => y),
      ).invoke(x, { ...config, metadata: { thread_id: "thread-1" } }),
    ).withConfig({ runName: "outer" });
    await outer.invoke("hi");

    const spans = exporter.getFinishedSpans();
    assert.deepStrictEqual(spans.map((s) => s.name).sort(), [
      "inner",
      "outer.workflow",
    ]);
    assert.strictEqual(
      findSpan(spans, "inner").attributes[SESSION_ID],
      "thread-1",
    );
    assert.strictEqual(
      findSpan(spans, "outer.workflow").attributes[SESSION_ID],
      undefined,
    );
  });

  void it("makes user_id metadata the user, under an enclosing user", async () => {
    const chain = RunnableLambda.from((x: string) => x)
      .withConfig({ runName: "step" })
      .pipe(RunnableLambda.from((x: string) => x));
    await chain.invoke("hi", { metadata: { user_id: 42 } });
    for (const span of exporter.getFinishedSpans()) {
      assert.strictEqual(span.attributes[USER_ID], "42");
    }

    exporter.reset();
    await observe({ name: "outer", userId: "outer-user" }, () =>
      chain.invoke("hi", { metadata: { user_id: "run-user" } }),
    );
    for (const span of exporter.getFinishedSpans()) {
      assert.strictEqual(span.attributes[USER_ID], "outer-user");
    }
  });

  void it("records the run's own tags as trace tags", async () => {
    const chain = RunnableLambda.from((x: string) => x)
      .withConfig({ runName: "step" })
      .pipe(RunnableLambda.from((x: string) => x));
    await chain.invoke("hi", { tags: ["prod", "prod", "langsmith:nostream"] });

    const spans = exporter.getFinishedSpans();
    // `seq:step:1` on the step and LangSmith's markers are left out
    for (const span of spans) {
      assert.deepStrictEqual(span.attributes[TAGS], ["prod"], span.name);
      assert.strictEqual(span.attributes["langchain.tags"], undefined);
    }
  });

  void it("takes the provider from ls_provider", async () => {
    class FakeBedrock extends FakeListChatModel {
      getLsParams(options: any) {
        return { ...super.getLsParams(options), ls_provider: "amazon_bedrock" };
      }
    }
    await new FakeBedrock({ responses: ["ok"] }).invoke("hi");

    const [span] = exporter.getFinishedSpans();
    // `bedrock`, the provider Laminar's prices use, not `aws.bedrock`
    assert.strictEqual(span.attributes["gen_ai.system"], "bedrock");
    assert.strictEqual(span.attributes["gen_ai.provider.name"], "bedrock");
  });

  void it("never fills one of request and response model from the other", async () => {
    class RequestModelOnly extends FakeListChatModel {
      getLsParams(options: any) {
        return { ...super.getLsParams(options), ls_model_name: "asked-for" };
      }
    }
    class ResponseModelOnly extends FakeListChatModel {
      async _generate() {
        const message = new AIMessage({
          content: "ok",
          response_metadata: { model_name: "served" },
        });
        return { generations: [{ text: "ok", message }] };
      }
    }
    await new RequestModelOnly({ responses: ["ok"] }).invoke("hi");
    await new ResponseModelOnly({ responses: ["ok"] }).invoke("hi");

    const [request, response] = exporter.getFinishedSpans();
    assert.strictEqual(request.attributes["gen_ai.request.model"], "asked-for");
    assert.strictEqual(request.attributes["gen_ai.response.model"], undefined);
    assert.strictEqual(response.attributes["gen_ai.request.model"], undefined);
    assert.strictEqual(response.attributes["gen_ai.response.model"], "served");
  });

  void it("skips nested runs LangSmith hides, and keeps a root one", async () => {
    const hidden = RunnableLambda.from((x: string) => x).withConfig({
      runName: "hidden",
      tags: ["langsmith:hidden"],
    });
    await RunnableLambda.from(async (x: string, config: any) =>
      hidden.invoke(x, config),
    )
      .withConfig({ runName: "outer" })
      .invoke("hi");
    assert.deepStrictEqual(
      exporter.getFinishedSpans().map((s) => s.name),
      ["outer.workflow"],
    );

    exporter.reset();
    await hidden.invoke("hi");
    assert.deepStrictEqual(
      exporter.getFinishedSpans().map((s) => s.name),
      ["hidden.workflow"],
    );
  });

  void it("records no LangGraph topology when recordGraph is off", async (t) => {
    setInstrumentOptions({ langgraph: { recordGraph: false } });
    const State = Annotation.Root({ value: Annotation<string> });
    const graph = new StateGraph(State)
      .addNode("first", (state) => ({ value: `${state.value}1` }))
      .addEdge(START, "first")
      .addEdge("first", END)
      .compile();
    const getGraph = t.mock.method(graph, "getGraph");

    await graph.invoke(
      { value: "" },
      { configurable: { thread_id: "thread-1" } },
    );

    const spans = exporter.getFinishedSpans();
    const root = findSpan(spans, "LangGraph.workflow");
    assert.strictEqual(root.attributes["gen_ai.conversation.id"], "thread-1");
    assert.ok(
      spans.every(
        (s) =>
          s.attributes["lmnr.association.properties.langgraph.nodes"] ===
            undefined &&
          s.attributes["lmnr.association.properties.langgraph.edges"] ===
            undefined,
      ),
    );
    // The graph is not even read
    assert.strictEqual(getGraph.mock.callCount(), 0);
  });

  void it("records langchain.metadata only when recordMetadata is on", async () => {
    const chain = RunnableLambda.from((x: string) => `${x}!`).withConfig({
      runName: "meta_chain",
      metadata: { customer: "acme" },
    });

    await chain.invoke("hi");
    let span = findSpan(exporter.getFinishedSpans(), "meta_chain.workflow");
    assert.strictEqual(span.attributes["langchain.metadata"], undefined);

    exporter.reset();
    setInstrumentOptions({ langchain: { recordMetadata: true } });
    await chain.invoke("hi");
    span = findSpan(exporter.getFinishedSpans(), "meta_chain.workflow");
    assert.deepStrictEqual(
      JSON.parse(span.attributes["langchain.metadata"] as string),
      { customer: "acme" },
    );
  });

  void it("does not record graph state on chain spans", async () => {
    const State = Annotation.Root({
      ...MessagesAnnotation.spec,
      topic: Annotation<string>,
    });
    const graph = new StateGraph(State)
      .addNode("answer", (state) => ({
        messages: [{ role: "assistant", content: "Sunny" }],
        topic: `${state.topic}!`,
      }))
      .addEdge(START, "answer")
      .addEdge("answer", END)
      .compile();

    const result = await graph.invoke({
      messages: [{ role: "user", content: "Weather?" }],
      topic: "weather",
    });
    // The graph itself still sees the messages
    assert.deepStrictEqual(
      result.messages.map((m) => m.content),
      ["Weather?", "Sunny"],
    );

    const spans = exporter.getFinishedSpans();
    const root = findSpan(spans, "LangGraph.workflow");
    const node = findSpan(spans, "execute_task answer");
    // Chain spans, the root included, drop everything but known-small keys
    for (const span of [root, node]) {
      assert.strictEqual(span.attributes["lmnr.span.input"], undefined);
      assert.strictEqual(span.attributes["lmnr.span.output"], undefined);
    }
    for (const span of spans) {
      for (const key of ["input", "output"]) {
        const value = span.attributes[`lmnr.span.${key}`];
        if (typeof value === "string") {
          assert.ok(!value.includes("Weather?"), `${span.name} ${key}`);
        }
      }
    }
  });

  void it("keeps only known-small keys on chain spans", async () => {
    const State = Annotation.Root({
      ...MessagesAnnotation.spec,
      prompt: Annotation<Record<string, unknown>>,
      tools: Annotation<string[]>,
      maxSteps: Annotation<number>,
      stepsTaken: Annotation<number>,
      executionId: Annotation<string>,
    });
    const graph = new StateGraph(State)
      .addNode("step", (state) => ({
        messages: [{ role: "assistant", content: "Done" }],
        stepsTaken: state.stepsTaken + 1,
      }))
      .addEdge(START, "step")
      .addEdge("step", END)
      .compile();

    await graph.invoke({
      messages: [{ role: "user", content: "Go" }],
      prompt: { messages: ["huge"], model: "gpt-5", thinkingEffort: "high" },
      tools: ["search"],
      maxSteps: 5,
      stepsTaken: 0,
      executionId: "exec-1",
    });

    const spans = exporter.getFinishedSpans();
    const smallInput = {
      maxSteps: 5,
      stepsTaken: 0,
      executionId: "exec-1",
      prompt: { model: "gpt-5", thinkingEffort: "high" },
    };
    for (const [name, output] of [
      ["LangGraph.workflow", { ...smallInput, stepsTaken: 1 }],
      ["execute_task step", { stepsTaken: 1 }],
    ] as const) {
      const span = findSpan(spans, name);
      const payload = (key: string) =>
        JSON.parse(span.attributes[`lmnr.span.${key}`] as string);
      assert.deepStrictEqual(payload("input"), smallInput);
      assert.deepStrictEqual(payload("output"), output);
    }
  });

  void it("nests provider calls made inside graph nodes", async () => {
    const model = chatOpenAI();
    const State = Annotation.Root({ value: Annotation<string> });
    const graph = new StateGraph(State)
      .addNode("call_model", async (state) => {
        const reply = await model.invoke(state.value);
        return { value: reply.content as string };
      })
      .addEdge(START, "call_model")
      .addEdge("call_model", END)
      .compile();

    await graph.invoke({ value: "Hi" });

    const spans = exporter.getFinishedSpans();
    const llm = findSpan(spans, "openai.chat");
    const node = findSpan(spans, "execute_task call_model");
    assert.strictEqual(parentOf(llm, spans), node);
    assert.deepStrictEqual(llm.attributes["lmnr.span.path"], [
      "LangGraph.workflow",
      "execute_task call_model",
      "openai.chat",
    ]);
  });

  void it("keeps concurrent graph runs apart", async () => {
    const State = Annotation.Root({ value: Annotation<string> });
    const build = (node: string) =>
      new StateGraph(State)
        .addNode(node, async (state) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { value: `${state.value}${node}` };
        })
        .addEdge(START, node)
        .addEdge(node, END)
        .compile();

    await Promise.all([
      build("alpha").invoke({ value: "" }),
      build("beta").invoke({ value: "" }),
    ]);

    const spans = exporter.getFinishedSpans();
    const roots = spans.filter((s) => s.name === "LangGraph.workflow");
    assert.strictEqual(roots.length, 2);
    for (const root of roots) {
      const nodeIds = JSON.parse(
        root.attributes[
          "lmnr.association.properties.langgraph.nodes"
        ] as string,
      ).map((n: any) => n.id);
      const task = spans.find((s) => parentOf(s, spans) === root)!;
      const taskNode = task.name.replace("execute_task ", "");
      assert.ok(nodeIds.includes(taskNode));
      assert.strictEqual(
        root.spanContext().traceId,
        task.spanContext().traceId,
      );
    }
    assert.notStrictEqual(
      roots[0].spanContext().traceId,
      roots[1].spanContext().traceId,
    );
  });

  void it("does not double-wrap on repeated initialization", async () => {
    reinitialize();
    reinitialize();
    await RunnableLambda.from((x: string) => x)
      .pipe(chatOpenAI())
      .invoke("Hi");

    const spans = exporter.getFinishedSpans();
    assert.deepStrictEqual(spans.map((s) => s.name).sort(), [
      "RunnableSequence.workflow",
      "openai.chat",
    ]);
  });

  void it("only patches the modules it is given", async () => {
    // Fresh shapes, so patch state from earlier tests does not interfere
    class CallbackManager {
      static _configureSync() {
        return undefined;
      }
    }
    const original = CallbackManager._configureSync;
    _resetConfiguration();
    initializeTracing({
      exporter,
      disableBatch: true,
      instrumentModules: {
        langchain: { callbackManagerModule: { CallbackManager } },
      },
    });
    assert.notStrictEqual(CallbackManager._configureSync, original);
    const manager: any = CallbackManager._configureSync();
    assert.ok(manager === undefined || manager.handlers);
  });
});
