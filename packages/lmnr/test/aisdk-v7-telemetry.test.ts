import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { TracingLevel } from "@lmnr-ai/types";
import { context, SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { experimental_decide, registerTelemetry } from "ai";
import { Experimental_DecisionMockModelV4 } from "ai/test";

import { observe, withTracingLevel } from "../src/decorators";
import { Laminar } from "../src/laminar";
import {
  _resetConfiguration,
  initializeTracing,
} from "../src/opentelemetry-lib/configuration";
import {
  aiSdkTelemetry,
  LaminarAiSdkTelemetry,
  registerAiSdkTelemetry,
} from "../src/opentelemetry-lib/instrumentation/aisdk/v7-integration";
import {
  ASSOCIATION_PROPERTIES,
  SESSION_ID,
  SPAN_INPUT,
  SPAN_OUTPUT,
  SPAN_TYPE,
  USER_ID,
} from "../src/opentelemetry-lib/tracing/attributes";

// Minimal synthetic v7 events — we don't need the real `ai` package runtime
// to test our Telemetry class; only the shapes. This mirrors how v7 would
// drive the integration in the real call path.

const mkStartEvent = (
  callId: string,
  overrides: Record<string, unknown> = {},
) => ({
  callId,
  operationId: "ai.generateText",
  provider: "openai",
  modelId: "gpt-4.1-nano",
  messages: [{ role: "user", content: "hi" }],
  system: "you are helpful",
  tools: undefined,
  toolChoice: undefined,
  activeTools: undefined,
  maxRetries: 2,
  timeout: undefined,
  headers: undefined,
  providerOptions: undefined,
  output: undefined,
  toolsContext: undefined,
  runtimeContext: undefined,
  ...overrides,
});

// The LanguageModel-level prompt the runtime attaches to onStepStart events
// (`event.promptMessages`). This is what the integration records verbatim as
// `gen_ai.input.messages` on the LLM span.
const defaultPromptMessages = [
  { role: "system", content: "you are helpful" },
  { role: "user", content: [{ type: "text", text: "hi" }] },
];

const mkStepStartEvent = (
  callId: string,
  stepNumber: number,
  overrides: Record<string, unknown> = {},
) => ({
  callId,
  provider: "openai",
  modelId: "gpt-4.1-nano",
  stepNumber,
  tools: undefined,
  toolChoice: undefined,
  activeTools: undefined,
  steps: [],
  providerOptions: undefined,
  output: undefined,
  runtimeContext: undefined,
  toolsContext: undefined,
  system: "you are helpful",
  messages: [{ role: "user", content: "hi" }],
  promptMessages: defaultPromptMessages,
  ...overrides,
});

const mkLlmCallStart = (
  callId: string,
  overrides: Record<string, unknown> = {},
) => ({
  callId,
  provider: "openai",
  modelId: "gpt-4.1-nano",
  tools: undefined,
  system: "you are helpful",
  messages: [{ role: "user", content: "hi" }],
  ...overrides,
});

const mkLlmCallEnd = (
  callId: string,
  overrides: Record<string, unknown> = {},
) => ({
  callId,
  provider: "openai",
  modelId: "gpt-4.1-nano",
  finishReason: "stop",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  content: [{ type: "text", text: "hello" }],
  responseId: "resp-123",
  ...overrides,
});

const mkStepEnd = (
  callId: string,
  stepNumber: number,
  overrides: Record<string, unknown> = {},
) => ({
  callId,
  stepNumber,
  model: { provider: "openai", modelId: "gpt-4.1-nano" },
  content: [{ type: "text", text: "hello" }],
  text: "hello",
  reasoning: [],
  reasoningText: undefined,
  files: [],
  sources: [],
  toolCalls: [],
  staticToolCalls: [],
  dynamicToolCalls: [],
  toolResults: [],
  staticToolResults: [],
  dynamicToolResults: [],
  finishReason: "stop",
  rawFinishReason: "stop",
  usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  warnings: undefined,
  request: {},
  response: { messages: [] },
  providerMetadata: undefined,
  toolsContext: undefined,
  runtimeContext: undefined,
  ...overrides,
});

const mkFinish = (callId: string, overrides: Record<string, unknown> = {}) => ({
  ...mkStepEnd(callId, 0),
  steps: [],
  totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  ...overrides,
});

void describe("AI SDK v7 LaminarTelemetry integration", () => {
  let exporter: InMemorySpanExporter;

  void beforeEach(() => {
    _resetConfiguration();
    exporter = new InMemorySpanExporter();
    initializeTracing({ exporter, disableBatch: true });
    Object.defineProperty(Laminar, "isInitialized", {
      value: true,
      writable: true,
    });
  });

  void afterEach(async () => {
    await exporter.shutdown();
  });

  void after(() => {
    trace.disable();
    context.disable();
  });

  void it("creates operation → step → llm span tree for generateText", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-1";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((s) => [s.name, s]));

    const op = spans.find((s) => s.name === "ai.generateText");
    assert.ok(op, "operation span missing");
    assert.equal(op.attributes[SPAN_TYPE], "DEFAULT");
    assert.equal(op.attributes["ai.operation"], "ai.generateText");
    assert.equal(op.attributes["gen_ai.system"], "openai");
    assert.equal(op.attributes["gen_ai.request.model"], "gpt-4.1-nano");
    // Verbatim operation output: the final content wrapped as one assistant
    // message — no legacy `ai.response.text` write.
    assert.deepEqual(JSON.parse(op.attributes[SPAN_OUTPUT] as string), [
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ]);
    assert.equal(op.attributes["ai.response.text"], undefined);
    assert.equal(op.attributes["ai.response.finishReason"], "stop");
    // Usage must NOT be stamped on the DEFAULT operation span — the backend
    // computes cost from gen_ai.usage.* on any span, so usage here would
    // double-count on top of the LLM-leaf children (LAM-1840).
    assert.equal(op.attributes["gen_ai.usage.input_tokens"], undefined);
    assert.equal(op.attributes["gen_ai.usage.output_tokens"], undefined);

    const step = spans.find((s) => s.name === "ai.step");
    assert.ok(step, "step span missing");
    assert.equal(step.attributes[SPAN_TYPE], "DEFAULT");
    assert.equal(step.attributes["ai.step.number"], 0);
    assert.equal(step.parentSpanContext?.spanId, op.spanContext().spanId);
    // Same double-counting guard for the DEFAULT step span.
    assert.equal(step.attributes["gen_ai.usage.input_tokens"], undefined);
    assert.equal(step.attributes["gen_ai.usage.output_tokens"], undefined);

    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    assert.equal(llm.attributes[SPAN_TYPE], "LLM");
    assert.equal(llm.attributes["gen_ai.system"], "openai");
    assert.equal(llm.attributes["gen_ai.request.model"], "gpt-4.1-nano");
    assert.equal(llm.attributes["gen_ai.response.model"], "gpt-4.1-nano");
    assert.equal(llm.attributes["gen_ai.response.id"], "resp-123");
    assert.equal(llm.attributes["gen_ai.response.finish_reason"], "stop");
    assert.equal(llm.attributes["gen_ai.usage.input_tokens"], 10);
    assert.equal(llm.attributes["gen_ai.usage.output_tokens"], 5);
    // Verbatim output: event.content untouched, wrapped in one assistant
    // message (`{role, content}`, NOT the old `{role, parts}` shape).
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.output.messages"] as string),
      [{ role: "assistant", content: [{ type: "text", text: "hello" }] }],
    );
    assert.equal(llm.parentSpanContext?.spanId, step.spanContext().spanId);

    // Verbatim input: the LanguageModel-level prompt from
    // onStepStart.promptMessages, recorded byte-for-byte as
    // gen_ai.input.messages. `ai.prompt.messages` is NOT written on v7 spans.
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.input.messages"] as string),
      defaultPromptMessages,
    );
    assert.equal(llm.attributes["ai.prompt.messages"], undefined);
    assert.equal(step.attributes["ai.prompt.messages"], undefined);

    // All three span kinds present.
    assert.ok(byName.has("ai.generateText"));
    assert.ok(byName.has("ai.step"));
  });

  void it("records gen_ai.tool.definitions on the LLM span when tools are present", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-tools";
    const tools = [
      {
        type: "function",
        name: "get_weather",
        description: "Get the weather for a city",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
        },
      },
    ];

    tel.onStart(mkStartEvent(callId, { tools }));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId, { tools }));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.tool.definitions"] as string),
      tools,
    );
  });

  void it("omits gen_ai.tool.definitions when no tools are present", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-no-tools";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    assert.equal(llm.attributes["gen_ai.tool.definitions"], undefined);
  });

  void it("records verbatim gen_ai.input.messages even when step spans are disabled", () => {
    // createStepSpan defaults to false — onStepStart must still stash
    // event.promptMessages BEFORE its early return so the following
    // onLanguageModelCallStart can stamp the verbatim prompt on the LLM span.
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-no-step";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    assert.ok(!spans.some((s) => s.name === "ai.step"), "no step span");
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.input.messages"] as string),
      defaultPromptMessages,
    );
  });

  void it("routes each step's stashed prompt to its own LLM span without step spans", () => {
    // Multi-step run with createStepSpan=false. v7's
    // languageModelCallStartEvent carries NO stepNumber, so the stash must be
    // keyed by callId alone — a stepKey(callId, stepNumber) key would make
    // step 1's lookup miss (callId:0 vs callId:1) and previously fired the
    // ModelMessage-level fallback, recording bytes that can never hash-match
    // the debugger replay cache.
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-multi-step";
    const step1PromptMessages = [
      ...defaultPromptMessages,
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "more" }] },
    ];

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onStepStart(
      mkStepStartEvent(callId, 1, { promptMessages: step1PromptMessages }),
    );
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 1));
    tel.onEnd(mkFinish(callId));

    const llmSpans = exporter
      .getFinishedSpans()
      .filter((s) => s.name.startsWith("ai.llm "));
    assert.equal(llmSpans.length, 2);
    assert.deepEqual(
      JSON.parse(llmSpans[0].attributes["gen_ai.input.messages"] as string),
      defaultPromptMessages,
    );
    assert.deepEqual(
      JSON.parse(llmSpans[1].attributes["gen_ai.input.messages"] as string),
      step1PromptMessages,
    );
  });

  void it("omits gen_ai.input.messages when no prompt was stashed", () => {
    // If onStepStart never fired (degenerate emitter), the LanguageModel-level
    // prompt is unavailable. The integration must OMIT gen_ai.input.messages
    // rather than fall back to the ModelMessage-level `instructions`+`messages`
    // on the call-start event: those bytes differ structurally from
    // `options.prompt` (raw string user content vs text-part arrays), so a
    // fallback-recorded input can never hash-match at replay time and would
    // silently degrade the whole debug run to live.
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-no-stash";

    tel.onStart(mkStartEvent(callId));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    assert.equal(llm.attributes["gen_ai.input.messages"], undefined);
  });

  void it("records the llm output in next-prompt shape", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-prompt-shape";
    const caller = { anthropic: { caller: { type: "direct" } } };
    const toolCall = {
      type: "tool-call",
      toolCallId: "tc-1",
      toolName: "get_components",
      input: { q: "x" },
      providerMetadata: caller,
      title: "Get components",
      toolMetadata: { source: "mcp" },
    };
    const content = [
      { type: "reasoning", text: "think", providerMetadata: { a: { s: 1 } } },
      { type: "text", text: "" },
      { type: "text", text: "Looking.", citations: [] },
      { type: "source", sourceType: "url", id: "s1", url: "https://x.y" },
      toolCall,
      {
        type: "tool-call",
        toolCallId: "tc-2",
        toolName: "nope",
        input: "not json",
        dynamic: true,
        invalid: true,
        error: { name: "AI_NoSuchToolError" },
      },
      {
        type: "file",
        file: { base64: "aGVsbG8=", mediaType: "image/png" },
        providerMetadata: { a: { f: 1 } },
      },
      {
        type: "tool-result",
        toolCallId: "ws1",
        toolName: "web_search",
        input: { query: "q" },
        output: [{ url: "u" }],
        providerExecuted: true,
      },
      {
        type: "tool-error",
        toolCallId: "ws2",
        toolName: "web_search",
        input: { query: "q2" },
        error: { error: "boom" },
        providerExecuted: true,
      },
      {
        type: "tool-result",
        toolCallId: "tc-0",
        toolName: "local",
        input: {},
        output: "ran locally",
      },
    ];

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(
      mkLlmCallEnd(callId, { finishReason: "tool-calls", content }),
    );
    tel.onStepFinish(
      mkStepEnd(callId, 0, { content: [toolCall], finishReason: "tool-calls" }),
    );
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.attributes[SPAN_TYPE] === "LLM");
    assert.ok(llm, "llm span missing");
    // What `toResponseMessages` + `convertToLanguageModelPrompt` send back in
    // the next prompt, so the output and its copy there hash the same.
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.output.messages"] as string),
      [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "think",
              providerOptions: { a: { s: 1 } },
            },
            { type: "text", text: "Looking." },
            {
              type: "tool-call",
              toolCallId: "tc-1",
              toolName: "get_components",
              input: { q: "x" },
              providerOptions: caller,
            },
            {
              type: "tool-call",
              toolCallId: "tc-2",
              toolName: "nope",
              input: {},
            },
            {
              type: "file",
              data: { type: "data", data: "aGVsbG8=" },
              mediaType: "image/png",
              providerOptions: { a: { f: 1 } },
            },
            {
              type: "tool-result",
              toolCallId: "ws1",
              toolName: "web_search",
              output: { type: "json", value: [{ url: "u" }] },
            },
            {
              type: "tool-result",
              toolCallId: "ws2",
              toolName: "web_search",
              output: { type: "error-json", value: { error: "boom" } },
            },
          ],
        },
      ],
    );
    // The step span is not deduplicated and keeps the parts as returned.
    const step = spans.find((s) => s.name === "ai.step");
    assert.ok(step, "step span missing");
    const stepOutput = JSON.parse(step.attributes[SPAN_OUTPUT] as string);
    assert.equal(stepOutput[0].content[0].title, "Get components");
    assert.deepEqual(stepOutput[0].content[0].providerMetadata, caller);
  });

  void it("makes tool spans flat siblings of llm under the step", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-2";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));

    // First: LLM returns a tool-call
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(
      mkLlmCallEnd(callId, {
        finishReason: "tool-calls",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-abc",
            toolName: "lookup",
            input: { city: "SF" },
          },
        ],
      }),
    );

    // Tool call begins and ends under step 0, flat sibling of the LLM span.
    tel.onToolExecutionStart({
      callId,
      toolCall: {
        toolCallId: "tc-abc",
        toolName: "lookup",
        input: { city: "SF" },
      },
      messages: [],
      toolContext: undefined,
    });
    tel.onToolExecutionEnd({
      callId,
      durationMs: 12,
      toolCall: {
        toolCallId: "tc-abc",
        toolName: "lookup",
        input: { city: "SF" },
      },
      toolContext: undefined,
      messages: [],
      toolOutput: { type: "tool-result", output: { weather: "sunny" } },
    });

    // Then step 0 finishes (with the tool call recorded).
    tel.onStepFinish(
      mkStepEnd(callId, 0, {
        text: "",
        toolCalls: [
          {
            toolCallId: "tc-abc",
            toolName: "lookup",
            input: { city: "SF" },
          },
        ],
        finishReason: "tool-calls",
      }),
    );

    // Step 1: a second LLM call that finalizes the answer.
    tel.onStepStart(mkStepStartEvent(callId, 1));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 1));
    tel.onEnd(mkFinish(callId, { stepNumber: 1 }));

    const spans = exporter.getFinishedSpans();

    const op = spans.find((s) => s.name === "ai.generateText");
    assert.ok(op);

    const tool = spans.find((s) => s.name === "ai.tool lookup");
    assert.ok(tool, "tool span missing");
    assert.equal(tool.attributes[SPAN_TYPE], "TOOL");
    assert.equal(tool.attributes["ai.toolCall.name"], "lookup");
    assert.equal(tool.attributes["ai.toolCall.id"], "tc-abc");
    assert.equal(tool.attributes["ai.toolCall.durationMs"], 12);
    assert.equal(tool.parentSpanContext?.spanId, op.spanContext().spanId);

    // LLM siblings under each step.
    const llmSpans = spans.filter((s) => s.name.startsWith("ai.llm "));
    assert.equal(llmSpans.length, 2);
    assert.equal(
      llmSpans[0].parentSpanContext?.spanId,
      op.spanContext().spanId,
    );
    assert.equal(
      llmSpans[1].parentSpanContext?.spanId,
      op.spanContext().spanId,
    );
  });

  void it("propagates tool span as parent for nested generateText (sub-agent)", async () => {
    const tel = new LaminarAiSdkTelemetry();
    const outerCallId = "outer-1";
    const innerCallId = "inner-1";

    tel.onStart(mkStartEvent(outerCallId));
    tel.onStepStart(mkStepStartEvent(outerCallId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(outerCallId));
    tel.onLanguageModelCallEnd(
      mkLlmCallEnd(outerCallId, {
        finishReason: "tool-calls",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc-x",
            toolName: "subagent",
            input: {},
          },
        ],
      }),
    );
    tel.onToolExecutionStart({
      callId: outerCallId,
      toolCall: { toolCallId: "tc-x", toolName: "subagent", input: {} },
      messages: [],
      toolContext: undefined,
    });

    // Drive a nested generateText inside executeTool.
    await tel.executeTool({
      callId: outerCallId,
      toolCallId: "tc-x",
      execute: () => {
        tel.onStart(
          mkStartEvent(innerCallId, { operationId: "ai.generateText" }),
        );
        tel.onStepStart(mkStepStartEvent(innerCallId, 0));
        tel.onLanguageModelCallStart(mkLlmCallStart(innerCallId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(innerCallId));
        tel.onStepFinish(mkStepEnd(innerCallId, 0));
        tel.onEnd(mkFinish(innerCallId));
        return Promise.resolve("ok");
      },
    });

    tel.onToolExecutionEnd({
      callId: outerCallId,
      durationMs: 1,
      toolCall: { toolCallId: "tc-x", toolName: "subagent", input: {} },
      toolContext: undefined,
      messages: [],
      toolOutput: { type: "tool-result", output: "ok" },
    });
    tel.onStepFinish(
      mkStepEnd(outerCallId, 0, {
        text: "",
        toolCalls: [{ toolCallId: "tc-x", toolName: "subagent", input: {} }],
        finishReason: "tool-calls",
      }),
    );
    tel.onEnd(mkFinish(outerCallId));

    const spans = exporter.getFinishedSpans();
    // The outer operation span's span id is shared — the inner operation
    // span's parent should be the outer tool span (tc-x).
    const outerTool = spans.find((s) => s.name === "ai.tool subagent");
    assert.ok(outerTool);

    const innerOpCandidates = spans.filter((s) => s.name === "ai.generateText");
    assert.equal(innerOpCandidates.length, 2);
    const innerOp = innerOpCandidates.find(
      (s) => s.parentSpanContext?.spanId === outerTool.spanContext().spanId,
    );
    assert.ok(
      innerOp,
      "inner operation span should be parented to the outer tool span",
    );
  });

  void it("records tool-error status when toolOutput is tool-error", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-err";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onToolExecutionStart({
      callId,
      toolCall: { toolCallId: "tc-err", toolName: "broken", input: {} },
      messages: [],
      toolContext: undefined,
    });
    tel.onToolExecutionEnd({
      callId,
      durationMs: 3,
      toolCall: { toolCallId: "tc-err", toolName: "broken", input: {} },
      toolContext: undefined,
      messages: [],
      toolOutput: { type: "tool-error", error: new Error("boom") },
    });
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const tool = spans.find((s) => s.name === "ai.tool broken");
    assert.ok(tool);
    assert.equal(tool.status.code, 2); // SpanStatusCode.ERROR
    assert.equal(tool.attributes["ai.toolCall.error"], "boom");
  });

  void it("creates a single LLM span for embed", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "embed-1";

    tel.onStart({
      callId,
      operationId: "ai.embed",
      provider: "openai",
      modelId: "text-embedding-3-small",
      value: "hello world",
      maxRetries: 2,
      headers: undefined,
      providerOptions: undefined,
    });
    tel.onEnd({
      callId,
      operationId: "ai.embed",
      provider: "openai",
      modelId: "text-embedding-3-small",
      value: "hello world",
      embedding: [0.1, 0.2, 0.3],
      usage: { inputTokens: 3, totalTokens: 3 },
      warnings: [],
      providerMetadata: undefined,
      response: { headers: {}, body: {} },
    });

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    const op = spans[0];
    assert.equal(op.name, "ai.embed");
    assert.equal(op.attributes[SPAN_TYPE], "LLM");
    assert.equal(op.attributes[SPAN_INPUT], "hello world");
    assert.equal(op.attributes["gen_ai.usage.input_tokens"], 3);
  });

  void describe("experimental_decide", () => {
    const questions = {
      queue: {
        type: "choice",
        instructions: "Which support queue should handle this ticket?",
        criteria: { billing: null, technical: null },
      },
      urgent: { type: "boolean", instructions: "Is this urgent?" },
    };
    const answers = {
      queue: { type: "choice", value: "billing" },
      urgent: { type: "boolean", probability: 0.91 },
    };
    const mkDecideStart = (
      callId: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      callId,
      operationId: "ai.decide",
      provider: "openai.decision",
      modelId: "gpt-6-luna",
      state: "I was charged twice this month.",
      questions,
      maxRetries: 2,
      headers: undefined,
      providerOptions: undefined,
      runtimeContext: undefined,
      ...overrides,
    });
    const mkDecideEnd = (
      callId: string,
      overrides: Record<string, unknown> = {},
    ) => ({
      ...mkDecideStart(callId),
      answers,
      usage: { inputTokens: 40, outputTokens: 4, totalTokens: 44 },
      warnings: [],
      rounding: undefined,
      providerMetadata: undefined,
      response: {
        id: "dec-123",
        timestamp: new Date(0),
        modelId: "gpt-6-luna-2026-09-01",
      },
      ...overrides,
    });

    void it("creates a single LLM span with questions as output schema", () => {
      const tel = new LaminarAiSdkTelemetry();
      tel.experimental_onDecideStart(
        mkDecideStart("dec-1", {
          functionId: "triage",
          runtimeContext: { userId: "u-1", sessionId: "s-1" },
        }),
      );
      tel.experimental_onDecideEnd(mkDecideEnd("dec-1"));

      const spans = exporter.getFinishedSpans();
      assert.equal(spans.length, 1);
      const span = spans[0];
      assert.equal(span.name, "ai.decide triage");
      assert.equal(span.attributes[SPAN_TYPE], "LLM");
      assert.equal(span.status.code, SpanStatusCode.OK);
      assert.equal(span.attributes["gen_ai.system"], "openai");
      assert.equal(span.attributes["gen_ai.request.model"], "gpt-6-luna");
      assert.equal(
        span.attributes["gen_ai.response.model"],
        "gpt-6-luna-2026-09-01",
      );
      assert.equal(span.attributes["gen_ai.response.id"], "dec-123");
      assert.equal(span.attributes[USER_ID], "u-1");
      assert.equal(span.attributes[SESSION_ID], "s-1");
      assert.equal(span.attributes["gen_ai.usage.input_tokens"], 40);
      assert.equal(span.attributes["gen_ai.usage.output_tokens"], 4);
      assert.deepEqual(
        JSON.parse(span.attributes["gen_ai.input.messages"] as string),
        [{ role: "user", content: "I was charged twice this month." }],
      );
      assert.deepEqual(
        JSON.parse(
          span.attributes["gen_ai.request.structured_output_schema"] as string,
        ),
        questions,
      );
      const output = JSON.parse(
        span.attributes["gen_ai.output.messages"] as string,
      );
      assert.equal(output.length, 1);
      assert.equal(output[0].role, "assistant");
      assert.deepEqual(JSON.parse(output[0].content), answers);
    });

    void it("serializes object and parts-array state into one user message", () => {
      const tel = new LaminarAiSdkTelemetry();
      tel.experimental_onDecideStart(
        mkDecideStart("dec-obj", { state: { ticket: "refund" } }),
      );
      tel.experimental_onDecideEnd(mkDecideEnd("dec-obj"));
      tel.experimental_onDecideStart(
        mkDecideStart("dec-parts", {
          state: [
            { type: "text", text: "look" },
            {
              type: "file",
              mediaType: "image/png",
              data: new Uint8Array([1, 2, 3]),
            },
          ],
        }),
      );
      tel.experimental_onDecideEnd(mkDecideEnd("dec-parts"));

      const [obj, parts] = exporter.getFinishedSpans();
      assert.deepEqual(
        JSON.parse(obj.attributes["gen_ai.input.messages"] as string),
        [{ role: "user", content: '{"ticket":"refund"}' }],
      );
      const partsMsgs = JSON.parse(
        parts.attributes["gen_ai.input.messages"] as string,
      );
      assert.equal(partsMsgs[0].role, "user");
      assert.deepEqual(partsMsgs[0].content[0], { type: "text", text: "look" });
      assert.equal(partsMsgs[0].content[1].data, "AQID");
    });

    void it("omits content when recordInputs/recordOutputs are false", () => {
      const tel = new LaminarAiSdkTelemetry({
        recordInputs: false,
        recordOutputs: false,
      });
      tel.experimental_onDecideStart(mkDecideStart("dec-2"));
      tel.experimental_onDecideEnd(mkDecideEnd("dec-2"));

      const [span] = exporter.getFinishedSpans();
      assert.equal(span.attributes["gen_ai.input.messages"], undefined);
      assert.equal(
        span.attributes["gen_ai.request.structured_output_schema"],
        undefined,
      );
      assert.equal(span.attributes["gen_ai.output.messages"], undefined);
      assert.equal(span.attributes["gen_ai.usage.input_tokens"], 40);
    });

    void it("closes the decide span as ERROR via onError", () => {
      const tel = new LaminarAiSdkTelemetry();
      tel.experimental_onDecideStart(mkDecideStart("dec-3"));
      tel.onError({ callId: "dec-3", error: new Error("empty choices") });

      const [span] = exporter.getFinishedSpans();
      assert.equal(span.name, "ai.decide");
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, "empty choices");
      assert.equal(span.events[0]?.name, "exception");
    });

    // The cases above feed synthetic events. These run the real
    // `experimental_decide`, so a rename of the hooks its restricted
    // dispatcher calls shows up here as a missing span.
    const mkDecisionModel = (
      doDecide?: NonNullable<
        ConstructorParameters<typeof Experimental_DecisionMockModelV4>[0]
      >["doDecide"],
    ) =>
      new Experimental_DecisionMockModelV4({
        provider: "openai.decision",
        modelId: "gpt-6-luna",
        doDecide:
          doDecide ??
          (async () => ({
            answers: {
              queue: { type: "choice", choice: "billing" },
              urgent: { type: "boolean", probability: 0.91 },
            },
            usage: { inputTokens: 40, outputTokens: 4 },
            warnings: [],
            response: { id: "dec-123", modelId: "gpt-6-luna-2026-09-01" },
          })),
      });
    const realQuestions = {
      queue: {
        type: "choice" as const,
        instructions: "Which support queue should handle this ticket?",
        criteria: { billing: "Charges and refunds", technical: "Bugs" },
      },
      urgent: { type: "boolean" as const, instructions: "Is this urgent?" },
    };

    void it("records the span for a real experimental_decide call", async () => {
      const tel = new LaminarAiSdkTelemetry();
      await experimental_decide({
        model: mkDecisionModel(),
        state: "I was charged twice this month.",
        questions: realQuestions,
        telemetry: { integrations: [tel as any], functionId: "triage" },
      });

      const spans = exporter.getFinishedSpans();
      assert.equal(spans.length, 1);
      const [span] = spans;
      assert.equal(span.name, "ai.decide triage");
      assert.equal(span.attributes[SPAN_TYPE], "LLM");
      assert.equal(span.status.code, SpanStatusCode.OK);
      assert.equal(span.attributes["gen_ai.request.model"], "gpt-6-luna");
      assert.equal(
        span.attributes["gen_ai.response.model"],
        "gpt-6-luna-2026-09-01",
      );
      assert.equal(span.attributes["gen_ai.usage.input_tokens"], 40);
      assert.deepEqual(
        JSON.parse(span.attributes["gen_ai.input.messages"] as string),
        [{ role: "user", content: "I was charged twice this month." }],
      );
      const [output] = JSON.parse(
        span.attributes["gen_ai.output.messages"] as string,
      );
      assert.equal(JSON.parse(output.content).queue.choice, "billing");
    });

    void it("records experimental_decide through registerTelemetry", async () => {
      const g = globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown[] };
      const previous = g.AI_SDK_TELEMETRY_INTEGRATIONS;
      g.AI_SDK_TELEMETRY_INTEGRATIONS = [];
      try {
        registerTelemetry(new LaminarAiSdkTelemetry() as any);
        await observe({ name: "outer" }, () =>
          experimental_decide({
            model: mkDecisionModel(),
            state: { ticket: "refund" },
            questions: realQuestions,
          }),
        );
      } finally {
        g.AI_SDK_TELEMETRY_INTEGRATIONS = previous;
      }

      const spans = exporter.getFinishedSpans();
      const decide = spans.find((s) => s.name === "ai.decide");
      const outer = spans.find((s) => s.name === "outer");
      assert.ok(decide, "ai.decide span was not exported");
      assert.ok(outer);
      assert.equal(
        decide.parentSpanContext?.spanId,
        outer.spanContext().spanId,
      );
    });

    void it("marks a failed real experimental_decide call as ERROR", async () => {
      const tel = new LaminarAiSdkTelemetry();
      await assert.rejects(
        experimental_decide({
          model: mkDecisionModel(async () => {
            throw new Error("decisions endpoint down");
          }),
          state: "I was charged twice this month.",
          questions: realQuestions,
          maxRetries: 0,
          telemetry: { integrations: [tel as any] },
        }),
      );

      const [span] = exporter.getFinishedSpans();
      assert.equal(span.name, "ai.decide");
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, "decisions endpoint down");
    });
  });

  void it("records reasoning text via gen_ai.output.messages", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-think";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(
      mkLlmCallEnd(callId, {
        content: [
          { type: "reasoning", text: "Let me think..." },
          { type: "text", text: "42" },
        ],
      }),
    );
    tel.onStepFinish(mkStepEnd(callId, 0, { text: "42" }));
    tel.onEnd(mkFinish(callId, { text: "42" }));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm);
    const outMsgs = JSON.parse(
      llm.attributes["gen_ai.output.messages"] as string,
    );
    // Verbatim: the reasoning/text parts survive exactly as the provider
    // returned them.
    assert.deepEqual(outMsgs, [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Let me think..." },
          { type: "text", text: "42" },
        ],
      },
    ]);
  });

  void it("factory helpers create independent integrations", () => {
    const a = aiSdkTelemetry();
    const b = aiSdkTelemetry();
    assert.notEqual(a, b);
    assert.ok(a instanceof LaminarAiSdkTelemetry);
  });

  void it("registerLaminarTelemetry appends to globalThis.AI_SDK_TELEMETRY_INTEGRATIONS", () => {
    const g = globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown[] };
    const before = g.AI_SDK_TELEMETRY_INTEGRATIONS?.length ?? 0;
    const integration = registerAiSdkTelemetry();
    assert.ok(Array.isArray(g.AI_SDK_TELEMETRY_INTEGRATIONS));
    assert.equal(g.AI_SDK_TELEMETRY_INTEGRATIONS.length, before + 1);
    assert.ok(g.AI_SDK_TELEMETRY_INTEGRATIONS.includes(integration));
    // Cleanup so subsequent tests don't accumulate.
    g.AI_SDK_TELEMETRY_INTEGRATIONS = g.AI_SDK_TELEMETRY_INTEGRATIONS.filter(
      (x) => x !== integration,
    );
  });

  void it("onError scopes error to the callId on the event", () => {
    const tel = new LaminarAiSdkTelemetry();
    tel.onStart(mkStartEvent("call-A"));
    tel.onStart(mkStartEvent("call-B"));

    tel.onError({ callId: "call-A", error: new Error("A broke") });

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1, "only the errored op span should have ended");
    assert.equal(spans[0].name, "ai.generateText");
    assert.equal(spans[0].status.code, 2); // SpanStatusCode.ERROR
    assert.equal(spans[0].status.message, "A broke");

    // call-B must still be open and unaffected — onFinish will close it.
    tel.onEnd(mkFinish("call-B"));
    const after = exporter.getFinishedSpans();
    const b = after.find(
      (s) =>
        s.name === "ai.generateText" && s.status.code !== SpanStatusCode.ERROR,
    );
    assert.ok(b, "unrelated concurrent op must finish OK");
  });

  void it("onError doesn't flag other ops when no callId and multiple in-flight", () => {
    const tel = new LaminarAiSdkTelemetry();
    tel.onStart(mkStartEvent("call-X"));
    tel.onStart(mkStartEvent("call-Y"));

    tel.onError(new Error("ambiguous"));

    // No spans should have ended yet — we refused to guess which op failed.
    assert.equal(exporter.getFinishedSpans().length, 0);

    tel.onEnd(mkFinish("call-X"));
    tel.onEnd(mkFinish("call-Y"));
    const ended = exporter.getFinishedSpans();
    for (const s of ended) {
      assert.notEqual(s.status.code, 2, "no op should be marked errored");
    }
  });

  void it("onError closes step/llm/tool child spans for the errored callId", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-leaky";
    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onToolExecutionStart({
      callId,
      toolCall: { toolCallId: "tc-leak", toolName: "broken", input: {} },
      messages: [],
      toolContext: undefined,
    });
    // Provider emits onError without onLanguageModelCallEnd / onStepFinish /
    // onFinish / onToolExecutionEnd. Without cleanup those spans would leak.
    tel.onError({ callId, error: new Error("mid-stream") });

    const spans = exporter.getFinishedSpans();
    const names = spans.map((s) => s.name).sort();
    assert.deepEqual(names, [
      "ai.generateText",
      "ai.llm openai:gpt-4.1-nano",
      "ai.tool broken",
    ]);
  });

  void it("onError marks the model call that was still open as failed", () => {
    // AI SDK skips onLanguageModelCallEnd for a call that throws (e.g. an
    // APICallError). The LLM span must carry the exception event: that is
    // what app-server and the trajectory file read as a failure.
    const tel = new LaminarAiSdkTelemetry();
    tel.onStart(mkStartEvent("call-failed"));
    tel.onStepStart(mkStepStartEvent("call-failed", 0));
    tel.onLanguageModelCallStart(mkLlmCallStart("call-failed"));
    tel.onStart(mkStartEvent("call-other"));
    tel.onStepStart(mkStepStartEvent("call-other", 0));
    tel.onLanguageModelCallStart(mkLlmCallStart("call-other"));
    tel.onError({ callId: "call-failed", error: new TypeError("bad model") });

    const llm = exporter
      .getFinishedSpans()
      .find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm);
    assert.equal(llm.status.code, 2);
    const events = llm.events.filter((e) => e.name === "exception");
    assert.equal(events.length, 1);
    assert.equal(events[0].attributes?.["exception.message"], "bad model");
    // The other operation's call is untouched (still open).
    assert.equal(exporter.getFinishedSpans().length, 2);
    tel.onEnd(mkFinish("call-other"));
    const other = exporter
      .getFinishedSpans()
      .filter((s) => s.name.startsWith("ai.llm "))
      .find((s) => s !== llm);
    assert.ok(other);
    assert.notEqual(other.status.code, 2);
  });

  void it("onFinish closes orphaned tool spans for the callId", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-tool-orphan";
    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onToolExecutionStart({
      callId,
      toolCall: { toolCallId: "tc-orphan", toolName: "lookup", input: {} },
      messages: [],
      toolContext: undefined,
    });
    // Provider never emits onToolExecutionEnd — onFinish must still close
    // the tool span so it doesn't leak in the tracing backend or the map.
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const names = spans.map((s) => s.name).sort();
    assert.ok(names.includes("ai.tool lookup"));
    assert.ok(names.includes("ai.generateText"));
  });

  void it("onFinish ends orphan children before the parent operation span", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-order";
    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onToolExecutionStart({
      callId,
      toolCall: { toolCallId: "tc-order", toolName: "lookup", input: {} },
      messages: [],
      toolContext: undefined,
    });
    // Provider skipped every per-child end callback. onFinish must end
    // children BEFORE the parent so the parent's endTime is the latest.
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const op = spans.find((s) => s.name === "ai.generateText");
    const step = spans.find((s) => s.name === "ai.step");
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    const tool = spans.find((s) => s.name === "ai.tool lookup");
    assert.ok(op && step && llm && tool);

    const toHr = (t: [number, number]) => t[0] * 1e9 + t[1];
    const opEnd = toHr(op.endTime);
    for (const child of [step, llm, tool]) {
      assert.ok(
        toHr(child.endTime) <= opEnd,
        `${child.name} ended after parent operation`,
      );
    }
    // Tool spans are children of step spans — step must end AFTER tool.
    assert.ok(
      toHr(tool.endTime) <= toHr(step.endTime),
      "tool span ended after parent step span",
    );
  });

  void it("onError ends orphan tool spans before their parent step span", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-error-order";
    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onToolExecutionStart({
      callId,
      toolCall: { toolCallId: "tc-err-order", toolName: "lookup", input: {} },
      messages: [],
      toolContext: undefined,
    });
    // Provider crashed mid-tool-execution; onError must end tool BEFORE step.
    tel.onError({ callId, error: new Error("boom") });

    const spans = exporter.getFinishedSpans();
    const step = spans.find((s) => s.name === "ai.step");
    const tool = spans.find((s) => s.name === "ai.tool lookup");
    assert.ok(step && tool);

    const toHr = (t: [number, number]) => t[0] * 1e9 + t[1];
    assert.ok(
      toHr(tool.endTime) <= toHr(step.endTime),
      "tool span ended after parent step span on error path",
    );
  });

  void it("onFinish records tool-call-only content verbatim on SPAN_OUTPUT", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-tool-only";
    const toolCallContent = [
      {
        type: "tool-call",
        toolCallId: "tc-1",
        toolName: "lookup",
        input: '{"q":"x"}',
      },
    ];
    tel.onStart(mkStartEvent(callId));
    tel.onEnd(
      mkFinish(callId, {
        text: "",
        content: toolCallContent,
        toolCalls: toolCallContent,
        finishReason: "tool-calls",
      }),
    );

    const spans = exporter.getFinishedSpans();
    const op = spans.find((s) => s.name === "ai.generateText");
    assert.ok(op);
    // Tool-call-only operations record the verbatim content — the tool-call
    // part untouched, `input` still the raw JSON string the provider emitted.
    assert.deepEqual(JSON.parse(op.attributes[SPAN_OUTPUT] as string), [
      { role: "assistant", content: toolCallContent },
    ]);
    assert.equal(op.attributes["ai.response.toolCalls"], undefined);
  });

  void it("onFinish honors finishReason === 'error' and marks the op ERROR", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-finish-error";
    tel.onStart(mkStartEvent(callId));
    tel.onEnd(mkFinish(callId, { finishReason: "error" }));

    const spans = exporter.getFinishedSpans();
    const op = spans.find((s) => s.name === "ai.generateText");
    assert.ok(op);
    assert.equal(op.status.code, 2); // SpanStatusCode.ERROR
    assert.equal(op.attributes["ai.response.finishReason"], "error");
  });

  void it("applies cache write and read tokens from v6+ inputTokenDetails", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-cache";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    tel.onLanguageModelCallEnd(
      mkLlmCallEnd(callId, {
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          inputTokenDetails: {
            noCacheTokens: 40,
            cacheReadTokens: 30,
            cacheWriteTokens: 30,
          },
          outputTokenDetails: {
            textTokens: 15,
            reasoningTokens: 5,
          },
        },
      }),
    );
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm);
    assert.equal(llm.attributes["gen_ai.usage.cache_read.input_tokens"], 30);
    assert.equal(llm.attributes["gen_ai.usage.cache_write.input_tokens"], 30);
    assert.equal(llm.attributes["gen_ai.usage.reasoning.output_tokens"], 5);
  });

  void it("accumulates streaming text-delta chunks via firstChunk/finish lifecycle markers", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-stream";

    tel.onStart(mkStartEvent(callId, { operationId: "ai.streamText" }));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    // Lifecycle marker: stream is now yielding deltas for this step.
    tel.onChunk({
      chunk: { type: "ai.stream.firstChunk", callId, stepNumber: 0 },
    });
    // Content chunks carry no callId / stepNumber — the integration must
    // route them via the latched active stream instead of requiring those
    // fields on the chunk itself.
    tel.onChunk({ chunk: { type: "text-delta", id: "d1", text: "he" } });
    tel.onChunk({ chunk: { type: "text-delta", id: "d1", text: "llo" } });
    tel.onChunk({
      chunk: { type: "ai.stream.finish", callId, stepNumber: 0 },
    });

    // Omit onLanguageModelCallEnd so onStepFinish has to flush the
    // buffered deltas — exercises the actual streaming path.
    tel.onStepFinish(
      mkStepEnd(callId, 0, {
        content: [],
        text: "",
      }),
    );
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    // The streaming fallback mirrors onLanguageModelCallEnd: it emits the
    // single verbatim gen_ai.output.messages shape (no legacy
    // ai.response.text / SPAN_OUTPUT), so the backend stores one consistent
    // output format that the debugger can replay.
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.output.messages"] as string),
      [{ role: "assistant", content: [{ type: "text", text: "hello" }] }],
    );
  });

  void it("records step usage on orphan LLM span when onLanguageModelCallEnd skipped", () => {
    const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
    const callId = "call-orphan-usage";

    tel.onStart(mkStartEvent(callId));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    // Provider skips onLanguageModelCallEnd (interrupted / errored mid-call),
    // so onStepFinish force-closes the open LLM span. The step usage must land
    // on the LLM leaf — otherwise cost drops to zero for this trace (LAM-1840
    // regression).
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "llm span missing");
    assert.equal(llm.attributes[SPAN_TYPE], "LLM");
    assert.equal(llm.attributes["gen_ai.usage.input_tokens"], 10);
    assert.equal(llm.attributes["gen_ai.usage.output_tokens"], 5);

    // Usage still must NOT leak onto the DEFAULT step / operation spans.
    const step = spans.find((s) => s.name === "ai.step");
    assert.ok(step, "step span missing");
    assert.equal(step.attributes["gen_ai.usage.input_tokens"], undefined);
    const op = spans.find((s) => s.name === "ai.generateText");
    assert.ok(op, "operation span missing");
    assert.equal(op.attributes["gen_ai.usage.input_tokens"], undefined);
  });

  void it("drops text-delta chunks that arrive without a preceding firstChunk marker", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-stream-no-marker";

    tel.onStart(mkStartEvent(callId, { operationId: "ai.streamText" }));
    tel.onStepStart(mkStepStartEvent(callId, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callId));
    // No firstChunk → no active stream → deltas must be dropped (we do NOT
    // want to mis-attribute to an arbitrary open LLM span).
    tel.onChunk({ chunk: { type: "text-delta", id: "d1", text: "ghost" } });
    tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
    tel.onStepFinish(mkStepEnd(callId, 0));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm);
    // "hello" comes from onLanguageModelCallEnd, NOT from the ghost delta.
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.output.messages"] as string),
      [{ role: "assistant", content: [{ type: "text", text: "hello" }] }],
    );
  });

  void it("does not misattribute text-delta chunks across concurrent streams", () => {
    // Two concurrent streamText calls share the same LaminarTelemetry
    // instance. Content chunks carry no callId, so after B's firstChunk
    // fires while A is still active, a naive LIFO pick would push A's
    // subsequent deltas into B's buffer. The integration must instead
    // decline to attribute deltas while the owner is ambiguous.
    const tel = new LaminarAiSdkTelemetry();
    const callA = "call-concurrent-a";
    const callB = "call-concurrent-b";

    tel.onStart(mkStartEvent(callA, { operationId: "ai.streamText" }));
    tel.onStart(mkStartEvent(callB, { operationId: "ai.streamText" }));
    tel.onStepStart(mkStepStartEvent(callA, 0));
    tel.onStepStart(mkStepStartEvent(callB, 0));
    tel.onLanguageModelCallStart(mkLlmCallStart(callA));
    tel.onLanguageModelCallStart(mkLlmCallStart(callB));

    // A starts streaming first, then emits a content delta while only A
    // is active — this one is unambiguous and MUST be attributed to A.
    tel.onChunk({
      chunk: { type: "ai.stream.firstChunk", callId: callA, stepNumber: 0 },
    });
    tel.onChunk({ chunk: { type: "text-delta", id: "d", text: "A-only" } });

    // B also starts streaming. Both streams are now active.
    tel.onChunk({
      chunk: { type: "ai.stream.firstChunk", callId: callB, stepNumber: 0 },
    });
    // This delta's owner is ambiguous (could belong to either A or B)
    // — a naive LIFO would incorrectly push it onto B's buffer.
    tel.onChunk({
      chunk: { type: "text-delta", id: "d", text: "ambiguous" },
    });
    tel.onChunk({
      chunk: { type: "ai.stream.finish", callId: callA, stepNumber: 0 },
    });
    // After A finishes, only B is active — this delta is unambiguously B's.
    tel.onChunk({ chunk: { type: "text-delta", id: "d", text: "B-only" } });
    tel.onChunk({
      chunk: { type: "ai.stream.finish", callId: callB, stepNumber: 0 },
    });

    // Close out via onStepFinish fallback so buffered deltas get flushed.
    tel.onStepFinish(mkStepEnd(callA, 0, { content: [], text: "" }));
    tel.onStepFinish(mkStepEnd(callB, 0, { content: [], text: "" }));
    tel.onEnd(mkFinish(callA));
    tel.onEnd(mkFinish(callB));

    const spans = exporter.getFinishedSpans();
    const llmSpans = spans.filter((s) => s.name.startsWith("ai.llm "));
    assert.equal(llmSpans.length, 2);
    // The ambiguous delta must NOT appear on either span's buffered output.
    for (const s of llmSpans) {
      const out = s.attributes["gen_ai.output.messages"];
      if (typeof out === "string") {
        assert.ok(
          !out.includes("ambiguous"),
          `ambiguous delta misattributed: ${out}`,
        );
      }
    }
    // Unambiguous deltas were still attributed correctly.
    const operationIds = spans
      .filter((s) => s.attributes["ai.operation"] === "ai.streamText")
      .map((s) => s);
    assert.ok(operationIds.length === 2);
  });

  void it("emits minimum-set attributes on generateObject LLM span", () => {
    // generateObject / streamObject produce a single LLM span via
    // onObjectStepStart / onObjectStepFinish. The backend uses
    // gen_ai.request.model (REQUEST_MODEL) + gen_ai.response.model
    // (RESPONSE_MODEL) for model-routing and cost analytics; object-gen
    // spans must carry both, matching onLanguageModelCallEnd parity.
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-object";

    tel.onStart(mkStartEvent(callId, { operationId: "ai.generateObject" }));
    tel.onObjectStepStart({
      callId,
      stepNumber: 0,
      provider: "openai",
      modelId: "gpt-4.1-nano",
      providerOptions: undefined,
      headers: undefined,
      promptMessages: [{ role: "user", content: "hi" }],
    });
    tel.onObjectStepFinish({
      callId,
      stepNumber: 0,
      provider: "openai",
      modelId: "gpt-4.1-nano",
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      objectText: '{"x":1}',
      msToFirstChunk: undefined,
      reasoning: undefined,
      warnings: undefined,
      request: {},
      response: {
        id: "resp-object-1",
        timestamp: new Date(),
        modelId: "gpt-4.1-nano-2024-07-18",
      },
      providerMetadata: undefined,
    });
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const llm = spans.find((s) => s.name.startsWith("ai.llm "));
    assert.ok(llm, "object-gen llm span missing");
    // Request-side (set in onObjectStepStart)
    assert.equal(
      llm.attributes["gen_ai.request.model"],
      "gpt-4.1-nano",
      "REQUEST_MODEL missing on object-gen llm span",
    );
    assert.equal(llm.attributes["ai.model.id"], "gpt-4.1-nano");
    assert.equal(llm.attributes["ai.model.provider"], "openai");
    // Response-side (set in onObjectStepFinish from event.response)
    assert.equal(
      llm.attributes["gen_ai.response.model"],
      "gpt-4.1-nano-2024-07-18",
      "RESPONSE_MODEL missing on object-gen llm span",
    );
    assert.equal(llm.attributes["gen_ai.response.id"], "resp-object-1");
    // Usage + finish reason still flow through
    assert.equal(llm.attributes["gen_ai.response.finish_reason"], "stop");
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.output.messages"] as string),
      [{ role: "assistant", content: [{ type: "text", text: '{"x":1}' }] }],
    );
    // Object-gen spans record the verbatim prompt from
    // onObjectStepStart.promptMessages.
    assert.deepEqual(
      JSON.parse(llm.attributes["gen_ai.input.messages"] as string),
      [{ role: "user", content: "hi" }],
    );
  });

  void it("appends functionId to name and sets attributes when functionId is provided", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-functionid";

    tel.onStart(mkStartEvent(callId, { functionId: "myFunction" }));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const op = spans.find((s) => s.name === "ai.generateText myFunction");
    assert.ok(op, "operation span with functionId suffix missing");
    assert.equal(op.attributes["operation.name"], "myFunction");
    assert.equal(
      typeof op.attributes["ai.prompt"],
      "string",
      "ai.prompt should be a string",
    );
    assert.equal(op.attributes["ai.functionId"], "myFunction");
  });

  void it("does not set operation.name or ai.prompt when functionId is absent", () => {
    const tel = new LaminarAiSdkTelemetry();
    const callId = "call-no-functionid";

    tel.onStart(mkStartEvent(callId));
    tel.onEnd(mkFinish(callId));

    const spans = exporter.getFinishedSpans();
    const op = spans.find((s) => s.name === "ai.generateText");
    assert.ok(op, "operation span missing");
    assert.equal(op.attributes["operation.name"], undefined);
    assert.equal(op.attributes["ai.prompt"], undefined);
  });

  void describe("runtimeContext / toolsContext parsing", () => {
    void it("sets user id, session id, tags and metadata from runtimeContext", () => {
      const tel = new LaminarAiSdkTelemetry();
      const callId = "call-runtime-context";

      tel.onStart(
        mkStartEvent(callId, {
          runtimeContext: {
            userId: "user-123",
            sessionId: "session-456",
            tags: ["test", "beta"],
            myKey: "myValue",
          },
        }),
      );
      tel.onEnd(mkFinish(callId));

      const spans = exporter.getFinishedSpans();
      const op = spans.find((s) => s.name === "ai.generateText");
      assert.ok(op, "operation span missing");
      assert.equal(op.attributes[USER_ID], "user-123");
      assert.equal(op.attributes[SESSION_ID], "session-456");
      assert.deepEqual(op.attributes[`${ASSOCIATION_PROPERTIES}.tags`], [
        "test",
        "beta",
      ]);
      assert.equal(
        op.attributes[`${ASSOCIATION_PROPERTIES}.metadata.myKey`],
        "myValue",
      );
    });

    void it("does not set userId/sessionId/tags attributes when runtimeContext is absent", () => {
      const tel = new LaminarAiSdkTelemetry();
      const callId = "call-no-runtime-context";

      tel.onStart(mkStartEvent(callId));
      tel.onEnd(mkFinish(callId));

      const spans = exporter.getFinishedSpans();
      const op = spans.find((s) => s.name === "ai.generateText");
      assert.ok(op, "operation span missing");
      assert.equal(op.attributes[USER_ID], undefined);
      assert.equal(op.attributes[SESSION_ID], undefined);
      assert.equal(op.attributes[`${ASSOCIATION_PROPERTIES}.tags`], undefined);
    });

    void it("ignores tags when not an array of strings", () => {
      const tel = new LaminarAiSdkTelemetry();
      const callId = "call-bad-tags";

      tel.onStart(
        mkStartEvent(callId, {
          runtimeContext: { tags: ["ok", 123] },
        }),
      );
      tel.onEnd(mkFinish(callId));

      const spans = exporter.getFinishedSpans();
      const op = spans.find((s) => s.name === "ai.generateText");
      assert.ok(op, "operation span missing");
      assert.equal(op.attributes[`${ASSOCIATION_PROPERTIES}.tags`], undefined);
    });

    void it("merges toolsContext and runtimeContext, with runtimeContext taking precedence", () => {
      const tel = new LaminarAiSdkTelemetry();
      const callId = "call-merge-contexts";

      tel.onStart(
        mkStartEvent(callId, {
          toolsContext: {
            userId: "from-tools",
            fromToolsOnly: "toolsValue",
          },
          runtimeContext: {
            userId: "from-runtime",
          },
        }),
      );
      tel.onEnd(mkFinish(callId));

      const spans = exporter.getFinishedSpans();
      const op = spans.find((s) => s.name === "ai.generateText");
      assert.ok(op, "operation span missing");
      // runtimeContext wins over toolsContext for overlapping keys.
      assert.equal(op.attributes[USER_ID], "from-runtime");
      // Non-overlapping toolsContext keys are still merged in as metadata.
      assert.equal(
        op.attributes[`${ASSOCIATION_PROPERTIES}.metadata.fromToolsOnly`],
        "toolsValue",
      );
    });

    void it("does not leak userId/sessionId/tags into generic metadata attributes", () => {
      const tel = new LaminarAiSdkTelemetry();
      const callId = "call-no-leak";

      tel.onStart(
        mkStartEvent(callId, {
          runtimeContext: {
            userId: "user-123",
            sessionId: "session-456",
            tags: ["test"],
            other: "value",
          },
        }),
      );
      tel.onEnd(mkFinish(callId));

      const spans = exporter.getFinishedSpans();
      const op = spans.find((s) => s.name === "ai.generateText");
      assert.ok(op, "operation span missing");
      assert.equal(
        op.attributes[`${ASSOCIATION_PROPERTIES}.metadata.userId`],
        undefined,
      );
      assert.equal(
        op.attributes[`${ASSOCIATION_PROPERTIES}.metadata.sessionId`],
        undefined,
      );
      assert.equal(
        op.attributes[`${ASSOCIATION_PROPERTIES}.metadata.tags`],
        undefined,
      );
      assert.equal(
        op.attributes[`${ASSOCIATION_PROPERTIES}.metadata.other`],
        "value",
      );
    });

    void describe("propagation to child spans", () => {
      const META_KEY = `${ASSOCIATION_PROPERTIES}.metadata.myKey`;
      const TAGS_KEY = `${ASSOCIATION_PROPERTIES}.tags`;

      const toolCall = (toolCallId: string, toolName = "lookup") => ({
        toolCallId,
        toolName,
        input: {},
      });

      const startTool = (
        tel: LaminarAiSdkTelemetry,
        callId: string,
        toolCallId: string,
        toolName?: string,
      ) =>
        tel.onToolExecutionStart({
          callId,
          toolCall: toolCall(toolCallId, toolName),
          messages: [],
          toolContext: undefined,
        });

      const endTool = (
        tel: LaminarAiSdkTelemetry,
        callId: string,
        toolCallId: string,
        toolName?: string,
      ) =>
        tel.onToolExecutionEnd({
          callId,
          durationMs: 1,
          toolCall: toolCall(toolCallId, toolName),
          toolContext: undefined,
          messages: [],
          toolOutput: { type: "tool-result", output: "ok" },
        });

      void it("stamps userId, sessionId and metadata on step, llm and tool spans", () => {
        const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
        const callId = "call-propagate";

        tel.onStart(
          mkStartEvent(callId, {
            runtimeContext: {
              userId: "user-123",
              sessionId: "session-456",
              tags: ["beta"],
              myKey: "myValue",
              nested: { a: 1 },
            },
          }),
        );
        tel.onStepStart(mkStepStartEvent(callId, 0));
        tel.onLanguageModelCallStart(mkLlmCallStart(callId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
        startTool(tel, callId, "tc-1");
        endTool(tel, callId, "tc-1");
        tel.onStepFinish(mkStepEnd(callId, 0));
        tel.onEnd(mkFinish(callId));

        const spans = exporter.getFinishedSpans();
        const op = spans.find((s) => s.name === "ai.generateText");
        const step = spans.find((s) => s.name === "ai.step");
        const llm = spans.find((s) => s.name.startsWith("ai.llm "));
        const tool = spans.find((s) => s.name === "ai.tool lookup");
        assert.ok(op && step && llm && tool, "missing span");

        for (const span of [op, step, llm, tool]) {
          assert.equal(span.attributes[USER_ID], "user-123", span.name);
          assert.equal(span.attributes[SESSION_ID], "session-456", span.name);
          assert.equal(span.attributes[META_KEY], "myValue", span.name);
          assert.equal(
            span.attributes[`${ASSOCIATION_PROPERTIES}.metadata.nested`],
            JSON.stringify({ a: 1 }),
            span.name,
          );
        }
        // Tags are span-level in the SDK: only the operation span gets them.
        assert.deepEqual(op.attributes[TAGS_KEY], ["beta"]);
        for (const span of [step, llm, tool]) {
          assert.equal(span.attributes[TAGS_KEY], undefined, span.name);
        }
      });

      void it("stamps the properties on llm and tool spans when step spans are disabled", () => {
        const tel = new LaminarAiSdkTelemetry();
        const callId = "call-propagate-no-step";

        tel.onStart(
          mkStartEvent(callId, {
            runtimeContext: { userId: "user-1", myKey: "v" },
          }),
        );
        tel.onStepStart(mkStepStartEvent(callId, 0));
        tel.onLanguageModelCallStart(mkLlmCallStart(callId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
        startTool(tel, callId, "tc-2");
        endTool(tel, callId, "tc-2");
        tel.onStepFinish(mkStepEnd(callId, 0));
        tel.onStepStart(mkStepStartEvent(callId, 1));
        tel.onLanguageModelCallStart(mkLlmCallStart(callId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
        tel.onStepFinish(mkStepEnd(callId, 1));
        tel.onEnd(mkFinish(callId));

        const spans = exporter.getFinishedSpans();
        const children = spans.filter(
          (s) => s.name.startsWith("ai.llm ") || s.name === "ai.tool lookup",
        );
        assert.equal(children.length, 3);
        for (const span of children) {
          assert.equal(span.attributes[USER_ID], "user-1", span.name);
          assert.equal(span.attributes[META_KEY], "v", span.name);
          assert.equal(span.attributes[SESSION_ID], undefined, span.name);
        }
      });

      void it("stamps the properties on the generateObject llm span", () => {
        const tel = new LaminarAiSdkTelemetry();
        const callId = "call-propagate-object";

        tel.onStart(
          mkStartEvent(callId, {
            operationId: "ai.generateObject",
            runtimeContext: { sessionId: "session-obj", myKey: "obj" },
          }),
        );
        tel.onObjectStepStart({
          callId,
          stepNumber: 0,
          provider: "openai",
          modelId: "gpt-4.1-nano",
          promptMessages: [{ role: "user", content: "hi" }],
        });
        tel.onObjectStepFinish({
          callId,
          stepNumber: 0,
          finishReason: "stop",
          objectText: '{"x":1}',
        });
        tel.onEnd(mkFinish(callId));

        const llm = exporter
          .getFinishedSpans()
          .find((s) => s.name.startsWith("ai.llm "));
        assert.ok(llm, "object llm span missing");
        assert.equal(llm.attributes[SESSION_ID], "session-obj");
        assert.equal(llm.attributes[META_KEY], "obj");
      });

      void it("does not set association attributes on children without runtimeContext", () => {
        const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
        const callId = "call-propagate-none";

        tel.onStart(mkStartEvent(callId));
        tel.onStepStart(mkStepStartEvent(callId, 0));
        tel.onLanguageModelCallStart(mkLlmCallStart(callId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
        startTool(tel, callId, "tc-3");
        endTool(tel, callId, "tc-3");
        tel.onStepFinish(mkStepEnd(callId, 0));
        tel.onEnd(mkFinish(callId));

        for (const span of exporter.getFinishedSpans()) {
          assert.equal(span.attributes[USER_ID], undefined, span.name);
          assert.equal(span.attributes[SESSION_ID], undefined, span.name);
          assert.equal(
            Object.keys(span.attributes).some((k) =>
              k.startsWith(`${ASSOCIATION_PROPERTIES}.metadata.`),
            ),
            false,
            span.name,
          );
        }
      });

      void it("ignores non-string userId / sessionId", () => {
        const tel = new LaminarAiSdkTelemetry();
        const callId = "call-propagate-bad-ids";

        tel.onStart(
          mkStartEvent(callId, {
            runtimeContext: { userId: 42, sessionId: { id: "x" } },
          }),
        );
        tel.onStepStart(mkStepStartEvent(callId, 0));
        tel.onLanguageModelCallStart(mkLlmCallStart(callId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
        tel.onStepFinish(mkStepEnd(callId, 0));
        tel.onEnd(mkFinish(callId));

        for (const span of exporter.getFinishedSpans()) {
          assert.equal(span.attributes[USER_ID], undefined, span.name);
          assert.equal(span.attributes[SESSION_ID], undefined, span.name);
          // Reserved keys never fall through to metadata either.
          assert.equal(
            span.attributes[`${ASSOCIATION_PROPERTIES}.metadata.userId`],
            undefined,
            span.name,
          );
        }
      });

      void it("keeps concurrent operations' properties separate", () => {
        const tel = new LaminarAiSdkTelemetry();

        tel.onStart(
          mkStartEvent("call-a", {
            runtimeContext: { userId: "user-a", myKey: "a" },
          }),
        );
        tel.onStart(
          mkStartEvent("call-b", {
            runtimeContext: { userId: "user-b", myKey: "b" },
          }),
        );
        for (const callId of ["call-a", "call-b"]) {
          tel.onStepStart(mkStepStartEvent(callId, 0));
          tel.onLanguageModelCallStart(mkLlmCallStart(callId));
          startTool(tel, callId, `tc-${callId}`, `tool-${callId}`);
        }
        for (const callId of ["call-b", "call-a"]) {
          endTool(tel, callId, `tc-${callId}`, `tool-${callId}`);
          tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
          tel.onStepFinish(mkStepEnd(callId, 0));
          tel.onEnd(mkFinish(callId));
        }

        const spans = exporter.getFinishedSpans();
        for (const suffix of ["a", "b"]) {
          const tool = spans.find(
            (s) => s.name === `ai.tool tool-call-${suffix}`,
          );
          assert.ok(tool, `tool span ${suffix} missing`);
          assert.equal(tool.attributes[USER_ID], `user-${suffix}`);
          assert.equal(tool.attributes[META_KEY], suffix);
          const llm = spans.find(
            (s) =>
              s.name.startsWith("ai.llm ") &&
              s.parentSpanContext?.spanId === tool.parentSpanContext?.spanId,
          );
          assert.ok(llm, `llm span ${suffix} missing`);
          assert.equal(llm.attributes[USER_ID], `user-${suffix}`);
          assert.equal(llm.attributes[META_KEY], suffix);
        }
      });

      void it("inherits association properties from an enclosing observe() and merges metadata", async () => {
        const tel = new LaminarAiSdkTelemetry({ createStepSpan: true });
        const callId = "call-in-observe";

        await observe(
          {
            name: "outer",
            userId: "outer-user",
            sessionId: "outer-session",
            metadata: { outerKey: "outer", myKey: "outer" },
          },
          async () => {
            tel.onStart(
              mkStartEvent(callId, {
                runtimeContext: { sessionId: "inner-session", myKey: "inner" },
              }),
            );
            tel.onStepStart(mkStepStartEvent(callId, 0));
            tel.onLanguageModelCallStart(mkLlmCallStart(callId));
            tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
            tel.onStepFinish(mkStepEnd(callId, 0));
            tel.onEnd(mkFinish(callId));
            await Promise.resolve();
          },
        );

        const spans = exporter.getFinishedSpans();
        const aiSpans = spans.filter((s) => s.name !== "outer");
        assert.equal(aiSpans.length, 3);
        for (const span of aiSpans) {
          // Not overridden by runtimeContext → inherited from observe().
          assert.equal(span.attributes[USER_ID], "outer-user", span.name);
          // runtimeContext wins over the enclosing context.
          assert.equal(span.attributes[SESSION_ID], "inner-session", span.name);
          assert.equal(span.attributes[META_KEY], "inner", span.name);
          // Parent metadata is merged in, not replaced.
          assert.equal(
            span.attributes[`${ASSOCIATION_PROPERTIES}.metadata.outerKey`],
            "outer",
            span.name,
          );
        }
      });

      void it("propagates into observe() and sub-agent spans inside executeTool", async () => {
        const tel = new LaminarAiSdkTelemetry();
        const outerCallId = "outer-propagate";
        const innerCallId = "inner-propagate";

        tel.onStart(
          mkStartEvent(outerCallId, {
            runtimeContext: {
              userId: "user-outer",
              sessionId: "session-outer",
              tags: ["outer-tag"],
              myKey: "outer",
              outerOnly: "x",
            },
          }),
        );
        tel.onStepStart(mkStepStartEvent(outerCallId, 0));
        tel.onLanguageModelCallStart(mkLlmCallStart(outerCallId));
        tel.onLanguageModelCallEnd(mkLlmCallEnd(outerCallId));
        startTool(tel, outerCallId, "tc-sub", "subagent");

        await tel.executeTool({
          callId: outerCallId,
          toolCallId: "tc-sub",
          execute: async () => {
            // A user's observe() inside the tool body.
            await observe({ name: "inside-tool" }, async () => {
              await Promise.resolve();
            });
            // A nested sub-agent with its own runtimeContext.
            tel.onStart(
              mkStartEvent(innerCallId, {
                operationId: "ai.streamText",
                runtimeContext: { userId: "user-inner", myKey: "inner" },
              }),
            );
            tel.onStepStart(mkStepStartEvent(innerCallId, 0));
            tel.onLanguageModelCallStart(mkLlmCallStart(innerCallId));
            tel.onLanguageModelCallEnd(mkLlmCallEnd(innerCallId));
            tel.onStepFinish(mkStepEnd(innerCallId, 0));
            tel.onEnd(mkFinish(innerCallId));
            return "ok";
          },
        });

        endTool(tel, outerCallId, "tc-sub", "subagent");
        tel.onStepFinish(mkStepEnd(outerCallId, 0));
        tel.onEnd(mkFinish(outerCallId));

        const spans = exporter.getFinishedSpans();

        const insideTool = spans.find((s) => s.name === "inside-tool");
        assert.ok(insideTool, "observe span inside tool missing");
        assert.equal(insideTool.attributes[USER_ID], "user-outer");
        assert.equal(insideTool.attributes[SESSION_ID], "session-outer");
        assert.equal(insideTool.attributes[META_KEY], "outer");
        assert.equal(
          insideTool.attributes[`${ASSOCIATION_PROPERTIES}.metadata.outerOnly`],
          "x",
        );
        assert.equal(insideTool.attributes[TAGS_KEY], undefined);

        const innerOp = spans.find((s) => s.name === "ai.streamText");
        assert.ok(innerOp, "inner operation span missing");
        const innerLlm = spans.find(
          (s) =>
            s.name.startsWith("ai.llm ") &&
            s.parentSpanContext?.spanId === innerOp.spanContext().spanId,
        );
        assert.ok(innerLlm, "inner llm span missing");
        for (const span of [innerOp, innerLlm]) {
          // Inner runtimeContext overrides the outer operation...
          assert.equal(span.attributes[USER_ID], "user-inner", span.name);
          assert.equal(span.attributes[META_KEY], "inner", span.name);
          // ...and inherits everything it doesn't override.
          assert.equal(span.attributes[SESSION_ID], "session-outer", span.name);
          assert.equal(
            span.attributes[`${ASSOCIATION_PROPERTIES}.metadata.outerOnly`],
            "x",
            span.name,
          );
          assert.equal(span.attributes[TAGS_KEY], undefined, span.name);
        }

        // The outer tool span itself keeps the outer properties.
        const outerTool = spans.find((s) => s.name === "ai.tool subagent");
        assert.ok(outerTool);
        assert.equal(outerTool.attributes[USER_ID], "user-outer");
        assert.equal(outerTool.attributes[META_KEY], "outer");
      });

      void it("keeps an enclosing withTracingLevel for spans inside executeTool", async () => {
        const tel = new LaminarAiSdkTelemetry();
        const callId = "call-tracing-level";

        await withTracingLevel(TracingLevel.META_ONLY, async () => {
          tel.onStart(
            mkStartEvent(callId, { runtimeContext: { userId: "u" } }),
          );
          tel.onStepStart(mkStepStartEvent(callId, 0));
          tel.onLanguageModelCallStart(mkLlmCallStart(callId));
          tel.onLanguageModelCallEnd(mkLlmCallEnd(callId));
          startTool(tel, callId, "tc-level", "lookup");
          await tel.executeTool({
            callId,
            toolCallId: "tc-level",
            execute: async () => {
              await observe({ name: "inside-tool" }, async () => {
                await Promise.resolve();
              });
              return "ok";
            },
          });
          endTool(tel, callId, "tc-level", "lookup");
          tel.onStepFinish(mkStepEnd(callId, 0));
          tel.onEnd(mkFinish(callId));
        });

        const insideTool = exporter
          .getFinishedSpans()
          .find((s) => s.name === "inside-tool");
        assert.ok(insideTool, "observe span inside tool missing");
        assert.equal(
          insideTool.attributes["lmnr.internal.tracing_level"],
          TracingLevel.META_ONLY,
        );
        assert.equal(insideTool.attributes[USER_ID], "u");
      });
    });
  });
});
