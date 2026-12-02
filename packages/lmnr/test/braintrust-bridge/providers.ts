/**
 * Mocked provider APIs (OpenAI chat / streaming / Responses, Anthropic) for
 * the fixture recorder and the bridge tests: a two-call tool loop each, so
 * a tool call turn appears as an output and in the next call's input.
 */
export const TOOL = {
  type: "function" as const,
  function: {
    name: "get_weather",
    description: "Weather in a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

const sse = (chunks: unknown[]) =>
  `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;

export const openaiFetch = async (url: any, init?: any): Promise<Response> => {
  const body = JSON.parse(init?.body ?? "{}");
  if (String(url).endsWith("/responses")) {
    const tools = body.tools ?? [];
    const answered =
      Array.isArray(body.input) &&
      body.input.some((i: any) => i.type === "function_call_output");
    const output =
      tools.length > 0 && !answered
        ? {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "get_weather",
            arguments: '{"city": "Paris"}',
            status: "completed",
          }
        : {
            type: "message",
            id: "msg_1",
            status: "completed",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: tools.length > 0 ? "It is sunny in Paris." : "Hi!",
                annotations: [],
              },
            ],
          };
    return Response.json({
      id: "resp_1",
      object: "response",
      created_at: 1,
      status: "completed",
      model: "gpt-4.1-mini",
      output: [output],
      parallel_tool_calls: true,
      tool_choice: "auto",
      tools,
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        total_tokens: 13,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    });
  }
  if (body.stream) {
    const base = {
      id: "chatcmpl-2",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o-mini",
    };
    return new Response(
      sse([
        {
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }],
        },
        { ...base, choices: [{ index: 0, delta: { content: "lo" } }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        {
          ...base,
          choices: [],
          usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
        },
      ]),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  const hasToolResult = (body.messages ?? []).some(
    (m: any) => m.role === "tool",
  );
  const message =
    hasToolResult || !body.tools
      ? { role: "assistant", content: "It is sunny in Paris." }
      : {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city": "Paris"}' },
            },
          ],
        };
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini-2024-07-18",
    choices: [
      {
        index: 0,
        message,
        finish_reason: message.content ? "stop" : "tool_calls",
      },
    ],
    usage: {
      prompt_tokens: 20,
      completion_tokens: 5,
      total_tokens: 25,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  });
};

export const anthropicFetch = async (
  _url: any,
  init?: any,
): Promise<Response> => {
  const body = JSON.parse(init?.body ?? "{}");
  const hasResult = (body.messages ?? []).some(
    (m: any) =>
      Array.isArray(m.content) &&
      m.content.some((b: any) => b.type === "tool_result"),
  );
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-5",
    content: hasResult
      ? [{ type: "text", text: "Sunny." }]
      : [
          { type: "text", text: "Let me check." },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "get_weather",
            input: { city: "Paris" },
          },
        ],
    stop_reason: hasResult ? "end_turn" : "tool_use",
    usage: {
      input_tokens: 30,
      output_tokens: 10,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 2,
    },
  });
};
