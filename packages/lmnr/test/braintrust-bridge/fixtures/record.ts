/**
 * Record the rows the Braintrust JS SDK uploads to `/logs3` (what the bridge
 * reads from `HTTPBackgroundLogger.unwrapLazyValues`) for each integration,
 * against mocked provider APIs and a local fake Braintrust API.
 *
 *   npx tsx test/braintrust-bridge/fixtures/record.ts \
 *     test/braintrust-bridge/fixtures/js-sdk-rows.json
 *
 * No keys needed. Run `biome check --write` on the output.
 */
import { writeFileSync } from "node:fs";

import Anthropic from "@anthropic-ai/sdk";
import {
  currentSpan,
  init,
  initLogger,
  traced,
  wrapAnthropic,
  wrapOpenAI,
} from "braintrust";
import OpenAI from "openai";

import { FakeBraintrust } from "../fake-braintrust";
import { anthropicFetch, openaiFetch, TOOL } from "../providers";

const main = async () => {
  const out = process.argv[2];
  const fake = await new FakeBraintrust().start();
  const logger = initLogger({
    projectName: "p",
    apiKey: "sk-test",
    appUrl: fake.url,
  });
  const records: Record<string, unknown[]> = {};

  const scenario = async (name: string, fn: () => Promise<void>) => {
    const before = fake.rows().length;
    try {
      await fn();
    } catch (e) {
      console.log(name, "raised", String(e));
    }
    await logger.flush();
    records[name] = fake.rows().slice(before);
  };

  await scenario("logger_log", async () => {
    logger.log({
      input: { q: "x" },
      output: "y",
      metadata: { user_id: "u-2" },
      tags: ["direct"],
    });
  });

  await scenario("traced", async () => {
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
              input: [
                { role: "system", content: "be brief" },
                { role: "user", content: "hello" },
              ],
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
  });

  await scenario("traced_error", async () => {
    await traced(
      async (span) => {
        span.log({ input: { x: 1 } });
        throw new Error("bad input");
      },
      { name: "boom" },
    );
  });

  await scenario("wrap_openai_tools", async () => {
    const client = wrapOpenAI(
      new OpenAI({ apiKey: "x", fetch: openaiFetch as typeof fetch }),
    );
    await traced(
      async () => {
        const messages: any[] = [
          { role: "user", content: "Weather in Paris?" },
        ];
        const r1 = await client.chat.completions.create({
          model: "gpt-4o-mini",
          messages,
          tools: [TOOL],
          temperature: 0.2,
        });
        messages.push(r1.choices[0].message);
        messages.push({
          role: "tool",
          tool_call_id: "call_1",
          content: "sunny",
        });
        await client.chat.completions.create({
          model: "gpt-4o-mini",
          messages,
          tools: [TOOL],
        });
      },
      { name: "tool_loop" },
    );
  });

  await scenario("wrap_openai_stream", async () => {
    const client = wrapOpenAI(
      new OpenAI({ apiKey: "x", fetch: openaiFetch as typeof fetch }),
    );
    const stream = await client.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    for await (const _chunk of stream) {
      // drain
    }
  });

  await scenario("wrap_openai_responses", async () => {
    const client = wrapOpenAI(
      new OpenAI({ apiKey: "x", fetch: openaiFetch as typeof fetch }),
    );
    await client.responses.create({
      model: "gpt-4.1-mini",
      input: "Hi",
      instructions: "Be nice",
    });
  });

  await scenario("wrap_openai_responses_tools", async () => {
    const client = wrapOpenAI(
      new OpenAI({ apiKey: "x", fetch: openaiFetch as typeof fetch }),
    );
    const tools = [
      {
        type: "function" as const,
        name: "get_weather",
        description: "Weather in a city",
        parameters: TOOL.function.parameters,
        strict: false,
      },
    ];
    await traced(
      async () => {
        const input: any[] = [{ role: "user", content: "Weather in Paris?" }];
        const r1 = await client.responses.create({
          model: "gpt-4.1-mini",
          input,
          tools,
        });
        input.push(...r1.output);
        const output = await traced(
          async (span) => {
            span.log({ input: { city: "Paris" }, output: "sunny" });
            return "sunny";
          },
          { name: "get_weather", type: "tool" },
        );
        input.push({ type: "function_call_output", call_id: "call_1", output });
        await client.responses.create({ model: "gpt-4.1-mini", input, tools });
      },
      { name: "responses_tool_loop" },
    );
  });

  await scenario("wrap_anthropic_tools", async () => {
    const client = wrapAnthropic(
      new Anthropic({ apiKey: "x", fetch: anthropicFetch as typeof fetch }),
    );
    const tools = [
      {
        name: "get_weather",
        description: "Weather",
        input_schema: {
          type: "object" as const,
          properties: { city: { type: "string" } },
        },
      },
    ];
    const messages: any[] = [{ role: "user", content: "Weather in Paris?" }];
    const r1 = await client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 100,
      system: "Be brief",
      messages,
      tools,
    });
    messages.push({ role: "assistant", content: r1.content });
    messages.push({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "sunny" },
      ],
    });
    await client.messages.create({
      model: "claude-sonnet-4-5",
      max_tokens: 100,
      messages,
      tools,
    });
  });

  await scenario("split_flush", async () => {
    const span = logger.startSpan({
      name: "long",
      event: { input: "question" },
    });
    await logger.flush();
    span.log({ output: "answer", metadata: { step: 2 } });
    span.end();
  });

  await scenario("feedback", async () => {
    const span = logger.startSpan({ name: "answer", event: { input: "q" } });
    span.log({ output: "a" });
    span.end();
    logger.logFeedback({
      id: span.id,
      scores: { correct: 1 },
      comment: "good",
      metadata: { by: "me" },
    });
  });

  await scenario("experiment", async () => {
    const experiment = init({
      project: "p",
      experiment: "e",
      apiKey: "sk-test",
      appUrl: fake.url,
    });
    experiment.traced(
      (span) => {
        span.log({ input: { q: 1 }, output: 2, scores: { exact: 1 } });
      },
      { name: "eval-task" },
    );
    await experiment.flush();
  });

  writeFileSync(out, JSON.stringify(records, null, 1));
  console.log(
    Object.fromEntries(Object.entries(records).map(([k, v]) => [k, v.length])),
  );
  await fake.close();
};

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
