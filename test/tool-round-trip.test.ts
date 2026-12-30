import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  normalizeContext,
  type AssistantMessage,
  type Context,
  type Model,
} from "@earendil-works/pi-ai";
import { PROVIDER_ID, SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import type { ChatMessage } from "../roam/core/messages.ts";
import type { getDeltaToolCalls } from "../roam/core/orchestration.ts";
import { sapAiCoreStreams } from "../roam/core/stream.ts";

const MODEL: Model<typeof SAP_AI_CORE_API> = {
  id: "gemini-4-neon",
  name: "Gemini Neon",
  api: SAP_AI_CORE_API,
  provider: PROVIDER_ID,
  baseUrl: "https://api.example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 2048,
} as Model<typeof SAP_AI_CORE_API>;

const API_KEY = JSON.stringify({
  clientid: "client",
  clientsecret: "secret",
  url: "https://auth.example.invalid",
  serviceurls: { AI_API_URL: "https://api.example.invalid" },
});
const SIGNATURE = `${"opaque+/".repeat(20)}=`;
const SIGNED_ID = `call_1__sig_${SIGNATURE}`;
const TOOL = {
  name: "multiply",
  description: "Multiply integers",
  parameters: {
    type: "object",
    properties: { a: { type: "integer" }, b: { type: "integer" } },
    required: ["a", "b"],
  },
};

afterEach(() => mock.restoreAll());

async function roundTrip(streamingSupported: boolean, multiCall = false): Promise<void> {
  const posted: ChatMessage[][] = [];
  mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
    }
    if (url.includes("/lm/deployments")) {
      return new Response(JSON.stringify({ resources: [{ id: "orchestration" }] }));
    }
    const body = JSON.parse(String(init?.body));
    posted.push([
      ...body.messages_history,
      ...body.config.modules.prompt_templating.prompt.template,
    ]);
    const first = posted.length === 1;
    if (streamingSupported) {
      const deltas: { content?: string; tool_calls?: ReturnType<typeof getDeltaToolCalls> }[] = first
        ? [
            { tool_calls: [{ index: 0, id: SIGNED_ID, function: { name: "multiply", arguments: "" } }] },
            { tool_calls: [{ index: 0, function: { arguments: '{"a":17,' } }] },
            { tool_calls: [{ index: 0, function: { arguments: '"b":23}' } }] },
          ]
        : [{ content: "391" }];
      if (first && multiCall) {
        deltas.push(
          { tool_calls: [{ index: 1, id: "call_2", function: { name: "multiply", arguments: "" } }] },
          { tool_calls: [{ index: 1, function: { arguments: '{"a":2,"b":3}' } }] },
        );
      }
      const chunks = deltas.map((delta) => ({ final_result: { choices: [{ index: 0, delta }] } }));
      return new Response(
        [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(JSON.stringify({
      final_result: {
        choices: [{
          index: 0,
          finish_reason: first ? "tool_calls" : "stop",
          message: first
            ? { role: "assistant", tool_calls: [{ id: SIGNED_ID, type: "function", function: { name: "multiply", arguments: '{"a":17,"b":23}' } }] }
            : { role: "assistant", content: "391" },
        }],
      },
    }));
  });

  const model = { ...MODEL, streamingSupported } as typeof MODEL;
  const context: Context = {
    messages: [{ role: "user", content: "Multiply 17 and 23 using the tool.", timestamp: 0 }],
    tools: [TOOL as any],
  };
  const options = { apiKey: API_KEY };
  const first = sapAiCoreStreams.stream(model, normalizeContext(context), options);
  for await (const _event of first) {}
  const persisted: AssistantMessage = JSON.parse(JSON.stringify(await first.result()));
  assert.equal(persisted.stopReason, "toolUse");
  const call = persisted.content.find((block) => block.type === "toolCall");
  assert.ok(call?.type === "toolCall");
  assert.equal(call.id, "call_1");
  assert.equal(call.thoughtSignature, SIGNATURE);
  assert.deepEqual(call.arguments, { a: 17, b: 23 });

  const calls = persisted.content.filter((block) => block.type === "toolCall");
  assert.deepEqual(calls.map((block) => block.id), multiCall ? ["call_1", "call_2"] : ["call_1"]);
  context.messages.push(persisted, ...calls.map((block) => ({
    role: "toolResult" as const,
    toolCallId: block.id,
    toolName: block.name,
    content: [{ type: "text" as const, text: String(Number(block.arguments.a) * Number(block.arguments.b)) }],
    isError: false,
    timestamp: 1,
  })));
  const second = sapAiCoreStreams.stream(model, normalizeContext(context), options);
  for await (const _event of second) {}
  const result = await second.result();
  assert.equal(result.stopReason, "stop");
  assert.ok(result.content.some((block) => block.type === "text" && block.text === "391"));
  const replay = posted[1]!;
  const assistant = replay.find((message) => message.role === "assistant");
  const toolResult = replay.find((message) => message.role === "tool");
  assert.equal(assistant?.tool_calls?.[0]?.id, SIGNED_ID, "Replay must preserve SAP's signature-bearing tool-call ID");
  assert.equal(toolResult?.tool_call_id, SIGNED_ID, "Tool result must reference the complete signed ID");
  assert.deepEqual(
    replay.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
    assistant?.tool_calls?.map((block) => block.id),
  );
}

describe("SAP tool-result round trips", () => {
  it("preserves signed IDs through streaming, persistence, and replay", async () => {
    await roundTrip(true);
  });

  it("preserves signed IDs through non-streaming, persistence, and replay", async () => {
    await roundTrip(false);
  });

  it("keeps signed and unsigned streaming calls distinct across argument deltas", async () => {
    await roundTrip(true, true);
  });
});
