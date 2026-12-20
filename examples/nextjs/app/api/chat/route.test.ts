import assert from "node:assert/strict";
import { afterEach, before, describe, it, mock } from "node:test";
import type { NextRequest } from "next/server";
import type { POST as PostHandler } from "./route";

const makeRequest = (body: Record<string, unknown>): NextRequest =>
  ({
    json: async () => body,
  }) as NextRequest;

describe("POST /api/chat", () => {
  const originalProvider = process.env.LLM_PROVIDER;
  let POST: typeof PostHandler;
  let openai: typeof import("@/lib/openai").openai;
  let anthropic: typeof import("@/lib/anthropic").anthropic;

  before(async () => {
    process.env.OPENAI_API_KEY ??= "test-openai-key";
    process.env.ANTHROPIC_API_KEY ??= "test-anthropic-key";
    ({ POST } = await import("./route"));
    ({ openai } = await import("@/lib/openai"));
    ({ anthropic } = await import("@/lib/anthropic"));
  });

  afterEach(() => {
    mock.restoreAll();
    if (originalProvider === undefined) {
      delete process.env.LLM_PROVIDER;
    } else {
      process.env.LLM_PROVIDER = originalProvider;
    }
  });

  it("defaults to supported OpenAI model gpt-5.6-luna when provider is omitted", async () => {
    delete process.env.LLM_PROVIDER;
    let capturedParams: Record<string, unknown> | undefined;

    mock.method(
      openai.chat.completions,
      "create",
      async (params: Record<string, unknown>) => {
        capturedParams = params;
        return {
          choices: [{ message: { content: "Hello from OpenAI" } }],
        };
      },
    );

    const res = await POST(
      makeRequest({ messages: [{ role: "user", content: "Hi" }] }),
    );
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.equal(data.message, "Hello from OpenAI");
    assert.equal(capturedParams?.model, "gpt-5.6-luna");
  });

  it("uses supported Anthropic model claude-haiku-4-5 when provider is anthropic", async () => {
    let capturedParams: Record<string, unknown> | undefined;

    mock.method(
      anthropic.messages,
      "create",
      async (params: Record<string, unknown>) => {
        capturedParams = params;
        return {
          content: [{ type: "text", text: "Hello from Anthropic" }],
        };
      },
    );

    const res = await POST(
      makeRequest({
        provider: "anthropic",
        messages: [{ role: "user", content: "Hi" }],
      }),
    );
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.equal(data.message, "Hello from Anthropic");
    assert.equal(capturedParams?.model, "claude-haiku-4-5");
  });
});
