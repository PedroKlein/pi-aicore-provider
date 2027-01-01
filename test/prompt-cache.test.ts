import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  normalizeContext,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { PROVIDER_ID, SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import { sapAiCoreStreams } from "../roam/core/stream.ts";

const API_KEY = JSON.stringify({
  clientid: "client",
  clientsecret: "secret",
  url: "https://auth.example.invalid",
  serviceurls: { AI_API_URL: "https://api.example.invalid" },
});

const SHORT = { type: "ephemeral" };
const LONG = { type: "ephemeral", ttl: "1h" };

function model(sapModelName: string, streamingSupported = true): Model<typeof SAP_AI_CORE_API> {
  return {
    id: sapModelName.split("--").at(-1),
    name: sapModelName,
    sapModelName,
    streamingSupported,
    api: SAP_AI_CORE_API,
    provider: PROVIDER_ID,
    baseUrl: "https://api.example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
    contextWindow: 200_000,
    maxTokens: 1024,
  } as unknown as Model<typeof SAP_AI_CORE_API>;
}

const tool = (name: string) =>
  ({ name, description: name, parameters: { type: "object", properties: {} } }) as any;

const toolTurn = (id: string, text: string): Context["messages"] => [
  {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "read", arguments: {} }],
    api: SAP_AI_CORE_API,
    provider: PROVIDER_ID,
    model: "claude-4.5-sonnet",
    stopReason: "toolUse",
    timestamp: 1,
  } as any,
  {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  },
];

const CONTEXT: Context = {
  systemPrompt: "system prompt",
  tools: [tool("write"), tool("read")],
  messages: [{ role: "user", content: "question", timestamp: 0 }],
};

async function send(
  target: Model<typeof SAP_AI_CORE_API>,
  context: Context = CONTEXT,
  options: SimpleStreamOptions = {},
  usage: Record<string, unknown> = { prompt_tokens: 1, completion_tokens: 1 },
  reasoning: { content: string; signature: string }[] = [],
) {
  let body: any;
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      return Response.json({ access_token: "token", expires_in: 3600 });
    }
    if (url.includes("/lm/deployments")) {
      return Response.json({ resources: [{ id: "deployment" }] });
    }
    body = JSON.parse(String(init?.body));
    const message = { role: "assistant", content: "ok" };
    const choices = (key: string, value: object) => [{ index: 0, [key]: value }];
    if (!body.config.stream) {
      return Response.json({
        final_result: {
          choices: choices("message", { ...message, reasoning_content: reasoning }),
          usage,
        },
      });
    }
    const deltas = [...reasoning.map((block) => ({ reasoning_content: [block] })), message];
    const chunks = deltas.map((delta) => ({
      final_result: { choices: choices("delta", delta), usage },
    }));
    const lines = [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"];
    return new Response(lines.map((line) => `data: ${line}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const stream = sapAiCoreStreams.streamSimple(target, normalizeContext(context), {
    apiKey: API_KEY,
    ...options,
  });
  const result = await stream.result();
  assert.equal(result.stopReason, "stop", result.errorMessage ?? "");
  const { template, tools } = body.config.modules.prompt_templating.prompt;
  return { result, tools, messages: [...body.messages_history, ...template] };
}

const text = (value: string, cache_control?: object) => [
  { type: "text", text: value, ...(cache_control ? { cache_control } : {}) },
];

const CLAUDE = "anthropic--claude-4.5-sonnet";

describe("Claude prompt caching", () => {
  const previous = process.env.PI_CACHE_RETENTION;
  afterEach(() => {
    mock.restoreAll();
    if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = previous;
  });

  for (const streaming of [true, false]) {
    it(`marks the system prompt, last tool and newest message (streaming: ${streaming})`, async () => {
      const { messages, tools } = await send(model(CLAUDE, streaming));
      assert.deepEqual(messages, [
        { role: "system", content: text("system prompt", SHORT) },
        { role: "user", content: text("question", SHORT) },
      ]);
      assert.deepEqual(
        tools.map((entry: any) => [entry.function.name, entry.cache_control]),
        [["write", undefined], ["read", SHORT]],
      );
    });
  }

  it("moves the marker to the newest tool result in an agent loop", async () => {
    const { messages } = await send(model(CLAUDE), {
      ...CONTEXT,
      messages: [...CONTEXT.messages, ...toolTurn("a", "first"), ...toolTurn("b", "second")],
    });
    assert.equal(messages.find((message) => message.role === "user").content, "question");
    assert.deepEqual(
      messages.filter((message) => message.role === "tool").map((message) => message.content),
      ["first", text("second", SHORT)],
    );
  });

  it("marks the message before an empty tool result", async () => {
    const { messages } = await send(model(CLAUDE), {
      ...CONTEXT,
      messages: [...CONTEXT.messages, ...toolTurn("a", "first"), ...toolTurn("b", "")],
    });
    assert.deepEqual(
      messages.filter((message) => message.role === "tool").map((message) => message.content),
      [text("first", SHORT), ""],
    );
  });

  it("asks for a one-hour cache when retention is long", async () => {
    const { messages, tools } = await send(model(CLAUDE), CONTEXT, { cacheRetention: "long" });
    assert.deepEqual(messages[0].content, text("system prompt", LONG));
    assert.deepEqual(messages[1].content, text("question", LONG));
    assert.deepEqual(tools[1].cache_control, LONG);
  });

  it("follows PI_CACHE_RETENTION when the request names no retention", async () => {
    process.env.PI_CACHE_RETENTION = "long";
    const { messages } = await send(model(CLAUDE));
    assert.deepEqual(messages[0].content, text("system prompt", LONG));
  });

  it("keeps the default lifetime for Claude models without a one-hour cache", async () => {
    const { messages } = await send(model("anthropic--claude-4-sonnet"), CONTEXT, {
      cacheRetention: "long",
    });
    assert.deepEqual(messages[0].content, text("system prompt", SHORT));
  });

  for (const [name, target, options] of [
    ["Claude with retention none", CLAUDE, { cacheRetention: "none" }],
    ["Gemini", "gcp--gemini-2.5-pro", {}],
    ["GPT", "gpt-4.1", {}],
  ] as const) {
    it(`sends no markers for ${name}`, async () => {
      const { messages, tools } = await send(model(target), CONTEXT, options);
      assert.ok(!JSON.stringify([messages, tools]).includes("cache_control"));
    });
  }

  for (const streaming of [true, false]) {
    it(`counts Claude's cached tokens beside its prompt tokens (streaming: ${streaming})`, async () => {
      const { result } = await send(model(CLAUDE, streaming), CONTEXT, {}, {
        prompt_tokens: 6,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 21_000, cache_creation_tokens: 500 },
      });
      const { cost, ...usage } = result.usage;
      assert.deepEqual(usage, {
        input: 6,
        output: 40,
        cacheRead: 21_000,
        cacheWrite: 500,
        totalTokens: 21_546,
      });
      assert.ok(cost.cacheRead > 0);
    });
  }

  it("prices one-hour cache writes as such", async () => {
    const { result } = await send(model(CLAUDE), CONTEXT, { cacheRetention: "long" }, {
      prompt_tokens: 6,
      completion_tokens: 40,
      prompt_tokens_details: { cache_creation_tokens: 500 },
    });
    assert.equal(result.usage.cacheWrite1h, 500);
  });

  it("subtracts cached tokens from the prompt tokens of other models", async () => {
    const { result } = await send(model("gcp--gemini-2.5-pro"), CONTEXT, {}, {
      prompt_tokens: 1000,
      completion_tokens: 40,
      prompt_tokens_details: { cached_tokens: 800 },
    });
    assert.equal(result.usage.input, 200);
    assert.equal(result.usage.cacheRead, 800);
    assert.equal(result.usage.totalTokens, 1040);
  });

  it("preserves the cached leading system message when a mid-conversation system section changes", async () => {
    const target = model(CLAUDE, true);
    const turn1 = await send(target, {
      ...CONTEXT,
      messages: [...CONTEXT.messages, ...toolTurn("call_1", "done")],
    });
    const transcript = normalizeContext({
      ...CONTEXT,
      messages: [...CONTEXT.messages, ...toolTurn("call_1", "done")],
    });
    transcript.messages.push({
      role: "system",
      content: "",
      sections: { plan: "Step 1 done" },
      timestamp: 2,
    });

    let body: any;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) return Response.json({ access_token: "token", expires_in: 3600 });
      if (url.includes("/lm/deployments")) return Response.json({ resources: [{ id: "deployment" }] });
      body = JSON.parse(String(init?.body));
      const lines = [JSON.stringify({ final_result: { choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } } }), "[DONE]"];
      return new Response(lines.map((line) => `data: ${line}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const stream = sapAiCoreStreams.streamSimple(target, transcript, { apiKey: API_KEY });
    await stream.result();
    const wire = [...body.messages_history, ...body.config.modules.prompt_templating.prompt.template];

    // System message #0 is byte-for-byte identical (including its cache_control marker).
    assert.deepEqual(wire[0], turn1.messages[0]);
    // The inline <system-update> carries the trailing cache_control marker.
    const tail = wire.at(-1);
    assert.equal(tail.role, "user");
    assert.equal(tail.content[0].cache_control.type, "ephemeral");
    assert.match(tail.content[0].text, /Updated system prompt section "plan":\n\nStep 1 done/);
  });

  for (const [streaming, reasoning] of [
    [true, [
      { content: "let me ", signature: "" },
      { content: "think", signature: "" },
      { content: "", signature: "signed" },
    ]],
    [false, [{ content: "let me think", signature: "signed" }]],
  ] as const) {
    it(`replays Claude's thinking with its signature (streaming: ${streaming})`, async () => {
      const target = model(CLAUDE, streaming);
      const { result } = await send(target, CONTEXT, {}, undefined, [...reasoning]);
      const { messages } = await send(target, {
        ...CONTEXT,
        messages: [
          ...CONTEXT.messages,
          JSON.parse(JSON.stringify(result)),
          { role: "user", content: "next", timestamp: 2 },
        ],
      });
      const assistant = messages.find((message) => message.role === "assistant");
      assert.deepEqual(assistant.reasoning_content, [
        { content: "let me think", signature: "signed" },
      ]);
    });
  }
});
