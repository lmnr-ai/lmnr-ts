/**
 * Langfuse → Laminar bridge (`Laminar.initialize({ bridges: ["langfuse"] })`)
 * on the @langfuse/* 6.x devDependencies. The shared suite is in
 * `langfuse-bridge/suite.ts`; `langfuse-bridge-v5.test.ts` and
 * `langfuse-bridge-v4.test.ts` run it on the older majors. The translation
 * tests below need no SDK and run once.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as core from "@langfuse/core";
import * as langchain from "@langfuse/langchain";
import * as openai from "@langfuse/openai";
import * as otel from "@langfuse/otel";
import * as tracing from "@langfuse/tracing";
import { type Attributes, type AttributeValue } from "@opentelemetry/api";
import OpenAI from "openai";

import { LLM_INSTRUMENTATIONS } from "../src/opentelemetry-lib/bridges";
import {
  costAttributes,
  modelParameterAttributes,
  providerAttributes,
  translateLangfuseSpan,
  usageAttributes,
} from "../src/opentelemetry-lib/bridges/langfuse/translate";
import { initializeLaminarInstrumentations } from "../src/opentelemetry-lib/tracing/instrumentations";
import { langfuseBridgeSuite } from "./langfuse-bridge/suite";

langfuseBridgeSuite({ major: 6, core, tracing, otel, openai, langchain });

void describe("Langfuse bridge instrumentations", () => {
  void it("skips Laminar's LLM auto-instrumentations unless instrumentModules is passed", () => {
    const names = (instrumentations: { instrumentationName: string }[]) =>
      instrumentations.map((i) => i.instrumentationName);

    const all = names(
      initializeLaminarInstrumentations({ exportSpans: false }),
    );
    const bridged = names(
      initializeLaminarInstrumentations({
        exportSpans: false,
        disabledInstrumentations: LLM_INSTRUMENTATIONS,
      }),
    );
    for (const dropped of [
      "@lmnr/openai-instrumentation",
      "@lmnr/anthropic-instrumentation",
      "@lmnr/langchain-instrumentation",
    ]) {
      assert.ok(all.includes(dropped), dropped);
      assert.ok(!bridged.includes(dropped), dropped);
    }
    // Claude Agent SDK and non-LLM instrumentations stay.
    for (const kept of all.filter((n) =>
      /claude|kernel|opencode|pinecone|chroma|qdrant/i.test(n),
    )) {
      assert.ok(bridged.includes(kept), kept);
    }
    assert.ok(bridged.some((n) => /claude/i.test(n)));

    // Explicit instrumentModules are honored verbatim.
    const explicit = names(
      initializeLaminarInstrumentations({
        exportSpans: false,
        instrumentModules: { OpenAI: OpenAI as any },
        disabledInstrumentations: LLM_INSTRUMENTATIONS,
      }),
    );
    assert.deepStrictEqual(explicit, ["@lmnr/openai-instrumentation"]);
  });
});

void describe("Langfuse bridge translation", () => {
  void it("adds input_* / output_* details back into the token totals", () => {
    assert.deepStrictEqual(
      usageAttributes(
        JSON.stringify({
          input: 7,
          output: 3,
          total: 15,
          input_cache_read: 2,
          input_cache_creation: 1,
          output_reasoning: 2,
        }),
      ),
      {
        "gen_ai.usage.input_tokens": 10,
        "gen_ai.usage.output_tokens": 5,
        "llm.usage.total_tokens": 15,
        "gen_ai.usage.cache_read.input_tokens": 2,
        "gen_ai.usage.cache_write.input_tokens": 1,
        "gen_ai.usage.reasoning.output_tokens": 2,
      },
    );
  });

  void it("adds Anthropic's cache fields to the input total", () => {
    assert.deepStrictEqual(
      usageAttributes({
        input: 50,
        output: 100,
        cache_read_input_tokens: 10000,
        cache_creation_input_tokens: 2000,
      }),
      {
        "gen_ai.usage.input_tokens": 12050,
        "gen_ai.usage.output_tokens": 100,
        "llm.usage.total_tokens": 12150,
        "gen_ai.usage.cache_read.input_tokens": 10000,
        "gen_ai.usage.cache_write.input_tokens": 2000,
      },
    );
  });

  void it("takes OpenAI-style usage shapes as totals", () => {
    assert.deepStrictEqual(
      usageAttributes({
        prompt_tokens: 11,
        completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 1 },
      }),
      {
        "gen_ai.usage.input_tokens": 11,
        "gen_ai.usage.output_tokens": 7,
        "llm.usage.total_tokens": 18,
        "gen_ai.usage.cache_read.input_tokens": 2,
        "gen_ai.usage.reasoning.output_tokens": 1,
      },
    );
    assert.deepStrictEqual(
      usageAttributes({ input_tokens: 4, output_tokens: 1 }),
      {
        "gen_ai.usage.input_tokens": 4,
        "gen_ai.usage.output_tokens": 1,
        "llm.usage.total_tokens": 5,
      },
    );
  });

  void it("sets cost only when cost_details is present", () => {
    assert.deepStrictEqual(costAttributes(undefined), {});
    assert.deepStrictEqual(costAttributes('{"input":1,"output":2}'), {
      "gen_ai.usage.input_cost": 1,
      "gen_ai.usage.output_cost": 2,
      "gen_ai.usage.cost": 3,
    });
  });

  void it("adds input and output details to the costs", () => {
    assert.deepStrictEqual(
      costAttributes({ input: 1, output: 1, cache_read_input_tokens: 0.5 }),
      {
        "gen_ai.usage.input_cost": 1.5,
        "gen_ai.usage.output_cost": 1,
        "gen_ai.usage.cost": 2.5,
      },
    );
    assert.deepStrictEqual(
      costAttributes({
        input: 1,
        output: 1,
        input_cached_tokens: 0.5,
        output_reasoning_tokens: 0.25,
        total: 2.75,
      }),
      {
        "gen_ai.usage.input_cost": 1.5,
        "gen_ai.usage.output_cost": 1.25,
        "gen_ai.usage.cost": 2.75,
      },
    );
  });

  void it("maps model parameters to gen_ai.request.* attributes", () => {
    assert.deepStrictEqual(
      modelParameterAttributes({
        "langfuse.observation.model.parameters": JSON.stringify({
          temperature: 1,
          top_p: 0.9,
          max_completion_tokens: 100,
          max_output_tokens: 50,
          frequency_penalty: 0,
          seed: 3,
          n: 2,
          stop: "END",
          reasoning_effort: "high",
          reasoning_summary: "auto",
          service_tier: "flex",
          verbosity: "low",
        }),
      }),
      {
        "gen_ai.request.temperature": 1,
        "gen_ai.request.top_p": 0.9,
        "gen_ai.request.max_tokens": 100,
        "gen_ai.request.frequency_penalty": 0,
        "gen_ai.request.seed": 3,
        "gen_ai.request.choice.count": 2,
        "gen_ai.request.stop_sequences": ["END"],
        "gen_ai.request.reasoning.level": "high",
        "gen_ai.request.reasoning_summary": "auto",
        "gen_ai.request.service_tier": "flex",
        // Only the unmapped parameters stay on Laminar's copy (the second
        // max-token name has nowhere to go).
        "langfuse.observation.model.parameters":
          '{"max_output_tokens":50,"verbosity":"low"}',
      },
    );
    // Non-numbers (Python LangChain's "Infinity") are skipped; the Responses
    // API's applied effort comes from the observation metadata.
    assert.deepStrictEqual(
      modelParameterAttributes({
        "langfuse.observation.model.parameters": '{"max_tokens":"Infinity"}',
        "langfuse.observation.metadata.reasoning":
          '{"effort":"low","summary":null}',
      }),
      { "gen_ai.response.reasoning.level": "low" },
    );
    // Fully mapped parameters are dropped.
    assert.deepStrictEqual(
      modelParameterAttributes({
        "langfuse.observation.model.parameters": '{"temperature":1}',
      }),
      {
        "gen_ai.request.temperature": 1,
        "langfuse.observation.model.parameters": undefined,
      },
    );
  });

  void it("drops converted langfuse.* attributes from Laminar's copy", () => {
    const { attributes } = translateLangfuseSpan(
      {
        "langfuse.observation.type": "generation",
        "langfuse.observation.model.name": "gpt-4o",
        "langfuse.observation.usage_details": '{"input":3,"output":1}',
        "langfuse.observation.cost_details": '{"total":0.1}',
        "langfuse.observation.input": '[{"role":"user","content":"hi"}]',
        "langfuse.observation.output": '{"role":"assistant","content":"yo"}',
        "langfuse.observation.metadata.team": "a",
      },
      undefined,
      "6.1.1",
    );
    for (const key of [
      "langfuse.observation.model.name",
      "langfuse.observation.usage_details",
      "langfuse.observation.cost_details",
      "langfuse.observation.input",
      "langfuse.observation.output",
    ]) {
      assert.ok(key in attributes, key);
      assert.strictEqual(attributes[key], undefined, key);
    }
    assert.ok(!("langfuse.observation.metadata.team" in attributes));

    // A raw input copied to `lmnr.span.input` is dropped; a value that wasn't
    // converted (a non-string on a non-LLM span) is left alone.
    const raw = translateLangfuseSpan(
      { "langfuse.observation.input": '{"q":"hi"}' },
      undefined,
      "6.1.1",
    ).attributes;
    assert.strictEqual(raw["lmnr.span.input"], '{"q":"hi"}');
    assert.ok("langfuse.observation.input" in raw);
    const kept = translateLangfuseSpan(
      { "langfuse.observation.input": ["a", "b"] },
      undefined,
      "6.1.1",
    ).attributes;
    assert.ok(!("langfuse.observation.input" in kept));
  });

  void it("takes the provider from LangChain's ls_provider", () => {
    // JSON-encoded in 6.x, raw before.
    assert.deepStrictEqual(
      providerAttributes({
        "langfuse.observation.metadata.ls_provider": '"openai"',
      }),
      { "gen_ai.system": "openai" },
    );
    assert.deepStrictEqual(
      providerAttributes({
        "langfuse.observation.metadata.ls_provider": "amazon_bedrock",
      }),
      { "gen_ai.system": "bedrock" },
    );
    assert.deepStrictEqual(providerAttributes({}), {});
  });

  void it("decodes JSON metadata values and ignores observation metadata", () => {
    const { attributes } = translateLangfuseSpan(
      {
        "langfuse.trace.metadata.a": '"x"',
        "langfuse.trace.metadata.b": "raw",
        "langfuse.trace.metadata.c": '{"nested":1}',
        "langfuse.observation.metadata.d": "obs",
      },
      undefined,
      "6.1.1",
    );
    assert.strictEqual(
      attributes["lmnr.association.properties.metadata.a"],
      "x",
    );
    assert.strictEqual(
      attributes["lmnr.association.properties.metadata.b"],
      "raw",
    );
    assert.strictEqual(
      attributes["lmnr.association.properties.metadata.c"],
      '{"nested":1}',
    );
    assert.strictEqual(
      attributes["lmnr.association.properties.metadata.d"],
      undefined,
    );
  });

  void it("reads trace attributes from the keys Langfuse's server reads", () => {
    const translate = (attrs: Attributes) =>
      translateLangfuseSpan(attrs, undefined, "6.1.1").attributes;

    // `langfuse.openai`'s documented metadata keys, JSON-encoded in 6.x.
    const fromMetadata = translate({
      "langfuse.observation.metadata.langfuse_session_id": '"s1"',
      "langfuse.observation.metadata.langfuse_user_id": '"u1"',
      "langfuse.observation.metadata.langfuse_tags": '["t1","t2"]',
      "langfuse.observation.metadata.k": '"v"',
    });
    assert.strictEqual(
      fromMetadata["lmnr.association.properties.session_id"],
      "s1",
    );
    assert.strictEqual(
      fromMetadata["lmnr.association.properties.user_id"],
      "u1",
    );
    assert.deepStrictEqual(fromMetadata["lmnr.association.properties.tags"], [
      "t1",
      "t2",
    ]);

    // The same keys in the one-JSON-object metadata form are read too, so a
    // key left out of Laminar's metadata is never lost.
    const fromObject = translate({
      "langfuse.trace.metadata": JSON.stringify({
        langfuse_session_id: "s2",
        langfuse_user_id: "u2",
        langfuse_tags: ["t3"],
        k: "v",
      }),
    });
    assert.strictEqual(
      fromObject["lmnr.association.properties.session_id"],
      "s2",
    );
    assert.strictEqual(fromObject["lmnr.association.properties.user_id"], "u2");
    assert.deepStrictEqual(fromObject["lmnr.association.properties.tags"], [
      "t3",
    ]);
    assert.strictEqual(
      fromObject["lmnr.association.properties.metadata.k"],
      "v",
    );
    assert.strictEqual(
      fromObject["lmnr.association.properties.metadata.langfuse_session_id"],
      undefined,
    );

    // A numeric id decodes to a number in 6.x; Langfuse keeps it as text.
    const numeric = translate({
      "langfuse.observation.metadata.langfuse_session_id": "12345",
      "user.id": 7,
    });
    assert.strictEqual(
      numeric["lmnr.association.properties.session_id"],
      "12345",
    );
    assert.strictEqual(numeric["lmnr.association.properties.user_id"], "7");

    // Langfuse's precedence: the `langfuse.*` compat keys, then `session.id`
    // / `user.id`, then metadata.
    const precedence = translate({
      "langfuse.session.id": "compat-s",
      "session.id": "s",
      "langfuse.user.id": "compat-u",
      "user.id": "u",
      "langfuse.observation.metadata.langfuse_session_id": '"meta-s"',
    });
    assert.strictEqual(
      precedence["lmnr.association.properties.session_id"],
      "compat-s",
    );
    assert.strictEqual(
      precedence["lmnr.association.properties.user_id"],
      "compat-u",
    );

    const tags = (value: AttributeValue) =>
      translate({ "langfuse.trace.tags": value })[
        "lmnr.association.properties.tags"
      ];
    assert.deepStrictEqual(tags(["a", "b", "a"]), ["a", "b"]);
    assert.deepStrictEqual(tags('["a","b"]'), ["a", "b"]);
    assert.deepStrictEqual(tags("a, b"), ["a", "b"]);
    assert.deepStrictEqual(tags("a"), ["a"]);
    // A JSON array passed as a string, then JSON-encoded by 6.x.
    assert.deepStrictEqual(tags(JSON.stringify('["a","b"]')), ["a", "b"]);
    assert.strictEqual(tags([]), undefined);
  });

  void it("promotes observation metadata on the root span only", () => {
    const attrs = {
      "langfuse.trace.metadata.team": '"a"',
      "langfuse.trace.metadata.env": '"prod"',
      "langfuse.observation.metadata.team": '"b"',
      "langfuse.observation.metadata.customer": '"acme"',
      "langfuse.observation.metadata.langfuse_session_id": '"s1"',
    };
    const metadata = (a: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(a)
          .filter(([k]) =>
            k.startsWith("lmnr.association.properties.metadata."),
          )
          .map(([k, v]) => [k.split(".").pop(), v]),
      );

    const root = translateLangfuseSpan(attrs, undefined, "6.1.1", false);
    // The observation's value wins, as in Langfuse; the session key is
    // consumed as the session id.
    assert.deepStrictEqual(metadata(root.attributes), {
      team: "b",
      env: "prod",
      customer: "acme",
    });
    const forced = translateLangfuseSpan(
      { ...attrs, "langfuse.internal.as_root": true },
      undefined,
      "6.1.1",
    );
    assert.strictEqual(
      forced.attributes["lmnr.association.properties.metadata.customer"],
      "acme",
    );
    const child = translateLangfuseSpan(attrs, undefined, "6.1.1");
    assert.deepStrictEqual(metadata(child.attributes), {
      team: "a",
      env: "prod",
    });
  });

  void it("keeps raw metadata strings before 6.x", () => {
    for (const version of ["4.6.1", "5.14.0", undefined]) {
      const { attributes } = translateLangfuseSpan(
        {
          "langfuse.trace.metadata.id": "12345",
          "langfuse.trace.metadata.flag": "true",
          "langfuse.trace.metadata.quoted": '"x"',
        },
        undefined,
        version,
      );
      assert.strictEqual(
        attributes["lmnr.association.properties.metadata.id"],
        "12345",
      );
      assert.strictEqual(
        attributes["lmnr.association.properties.metadata.flag"],
        "true",
      );
      assert.strictEqual(
        attributes["lmnr.association.properties.metadata.quoted"],
        '"x"',
      );
    }
  });

  void it("folds tool calls into content parts and merges Anthropic mirrors", () => {
    const { attributes } = translateLangfuseSpan(
      {
        "langfuse.observation.type": "generation",
        "langfuse.observation.input": JSON.stringify([
          {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "f", arguments: "{}" },
              },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "f", input: {} }],
            tool_calls: [{ id: "t1", name: "f", args: {} }],
          },
        ]),
      },
      { code: 2, message: "bad" },
      undefined,
    );
    assert.deepStrictEqual(
      JSON.parse(attributes["gen_ai.input.messages"] as string),
      [
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "c1", name: "f", arguments: "{}" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: "t1", name: "f", arguments: {} }],
        },
      ],
    );
  });
});
