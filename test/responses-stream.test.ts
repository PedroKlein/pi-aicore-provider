// Tests for roam/core/responses-stream.ts — the Responses API streamer adapter.
//
// Drives the real SSE parsing (sseJsonIterator) + pi-ai's processResponsesStream
// over a live-captured SSE fixture, via an injected fake client. No network.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { readFileSync } from "node:fs";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import { sseJsonIterator } from "../roam/core/http.ts";
import { SAP_AI_CORE_API, PROVIDER_ID } from "../roam/core/mapping.ts";
import { REASONING_LEVEL_MAP } from "../roam/core/reasoning.ts";
import {
  buildResponsesParams,
  streamResponsesWith,
  type ResponsesStreamClient,
} from "../roam/core/responses-stream.ts";

const SSE_TEXT = readFileSync(new URL("./fixtures/responses-sse.txt", import.meta.url), "utf8");

function toStream(text: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(text));
      controller.close();
    },
  });
}

/** A fake AiCoreClient whose postStream replays the SSE fixture. */
function fakeClient(sse: string, capture?: { path?: string; body?: unknown }): ResponsesStreamClient {
  return {
    async postStream(path, _rg, body) {
      if (capture) {
        capture.path = path;
        capture.body = body;
      }
      return sseJsonIterator(toStream(sse));
    },
  };
}

function responseFailedSse(
  events: string[] = [],
  output: unknown[] = [],
  responseFields: Record<string, unknown> = {},
): string {
  return [
    'data: {"type":"response.created","response":{"id":"resp_failed"}}',
    ...events.map((event) => `data: ${event}`),
    `data: ${JSON.stringify({
      type: "response.failed",
      sequence_number: 2,
      response: {
        id: "resp_failed",
        status: "failed",
        error: null,
        incomplete_details: null,
        model: "gpt-5",
        ...responseFields,
        output,
      },
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
}

const MODEL: Model<typeof SAP_AI_CORE_API> = {
  id: "gpt-5",
  name: "gpt-5",
  api: SAP_AI_CORE_API as any,
  provider: PROVIDER_ID,
  baseUrl: "https://example.invalid",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 16_384,
  thinkingLevelMap: REASONING_LEVEL_MAP as any,
} as Model<typeof SAP_AI_CORE_API>;

function userContext(): Context {
  return {
    messages: [{ role: "user", content: "What is 17 * 23? Use the calc tool then answer.", timestamp: 0 }],
    tools: [],
    systemPrompt: "",
  } as unknown as Context;
}

function replayContext(
  source: Pick<AssistantMessage, "api" | "provider" | "model">,
  thinkingSignature: string,
  toolId: string,
): Context {
  return {
    messages: [
      { role: "user", content: "first", timestamp: 0 },
      {
        role: "assistant",
        ...source,
        content: [
          { type: "thinking", thinking: "reasoning summary", thinkingSignature },
          { type: "toolCall", id: toolId, name: "calc", arguments: { a: 1 } },
        ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 0,
      },
      {
        role: "toolResult",
        toolCallId: toolId,
        toolName: "calc",
        content: [{ type: "text", text: "1" }],
        isError: false,
        timestamp: 0,
      },
      { role: "user", content: "continue", timestamp: 0 },
    ],
    tools: [],
    systemPrompt: "",
  } as unknown as Context;
}

async function collect(
  stream: AsyncIterable<AssistantMessageEvent> & { }, // event stream is async-iterable
): Promise<{ events: AssistantMessageEvent[]; final?: AssistantMessage }> {
  const events: AssistantMessageEvent[] = [];
  let final: AssistantMessage | undefined;
  for await (const evt of stream as AsyncIterable<AssistantMessageEvent>) {
    events.push(evt);
    if (evt.type === "done") final = evt.message;
    if (evt.type === "error") final = evt.error;
  }
  return { events, final };
}

// ---------- buildResponsesParams -----------------------------------------

describe("buildResponsesParams", () => {
  it("emits the wire model name, store:false, stream:true and never max_tokens", () => {
    const p = buildResponsesParams(MODEL, userContext(), { reasoning: "high", maxTokens: 4096 } as any);
    assert.equal(p.model, "gpt-5");
    assert.equal(p.store, false);
    assert.equal(p.stream, true);
    assert.equal((p as any).max_tokens, undefined);
  });

  it("maps reasoning + boosts max_output_tokens + requests encrypted_content", () => {
    const p = buildResponsesParams(MODEL, userContext(), { reasoning: "high", maxTokens: 500 } as any);
    assert.deepEqual(p.reasoning, { effort: "high", summary: "auto" });
    assert.deepEqual(p.include, ["reasoning.encrypted_content"]);
    assert.equal(p.max_output_tokens, 16_384);
  });

  it("omits reasoning when thinking is off, min output-token floor of 16", () => {
    const p = buildResponsesParams(MODEL, userContext(), { maxTokens: 4 } as any);
    assert.equal(p.reasoning, undefined);
    assert.equal(p.include, undefined);
    assert.equal(p.max_output_tokens, 16);
  });

  it("includes converted tools when present", () => {
    const ctx = userContext();
    (ctx as any).tools = [{ name: "calc", description: "Multiply", parameters: { type: "object", properties: {} } }];
    const p = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any);
    const tools = p.tools as any[];
    assert.ok(Array.isArray(tools) && tools.length === 1);
    assert.equal(tools[0].type, "function");
    assert.equal(tools[0].name, "calc");
  });

  it("resolves transcript tool and system-section deltas", () => {
    const ctx = {
      messages: [
        {
          role: "system",
          content: "base",
          sections: { rules: "rules", removed: "old" },
          toolsAdded: [
            { name: "read", description: "Read", parameters: { type: "object" } },
            { name: "old", description: "Old", parameters: { type: "object" } },
          ],
          timestamp: 0,
        },
        {
          role: "system",
          content: "later",
          sections: { removed: null, addendum: "new" },
          toolsRemoved: [{ name: "old" }],
          toolsAdded: [{ name: "bash", description: "Bash", parameters: { type: "object" } }],
          timestamp: 1,
        },
        { role: "user", content: "continue", timestamp: 2 },
      ],
    } as unknown as Context;

    const p = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any);
    assert.deepEqual((p.tools as any[]).map((tool) => tool.name), ["read", "bash"]);
    assert.equal((p.input as any[])[0].content, "base\n\nlater\n\nrules\n\nnew");
    assert.equal((p.input as any[]).filter((item) => item.role === "system").length, 1);
  });

  it("serializes the user turn into Responses input items", () => {
    const p = buildResponsesParams(MODEL, userContext(), { reasoning: "high" } as any);
    const input = p.input as any[];
    assert.ok(input.length >= 1);
    const user = input.find((i) => i.role === "user");
    assert.ok(user, "user message present in input");
    assert.equal(user.content[0].type, "input_text");
  });

  it("converts foreign reasoning and oversized item IDs instead of replaying them verbatim", () => {
    const foreignReasoningId = `rs_${"r".repeat(430)}`;
    const foreignToolId = `call_foreign|fc_${"i".repeat(430)}`;
    const ctx = replayContext(
      { api: "openai-responses", provider: "github-copilot", model: "gpt-5.5" },
      JSON.stringify({
        type: "reasoning",
        id: foreignReasoningId,
        encrypted_content: "opaque",
        summary: [],
      }),
      foreignToolId,
    );

    const p = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any);
    const input = p.input as any[];
    const call = input.find((item) => item.type === "function_call");
    const result = input.find((item) => item.type === "function_call_output");

    assert.equal(input.some((item) => item.type === "reasoning"), false);
    assert.ok(
      input.some((item) => item.type === "message" && item.content?.[0]?.text === "reasoning summary"),
      "foreign reasoning summary should remain as assistant text",
    );
    assert.equal(call.id, undefined);
    assert.ok(call.call_id.length <= 64);
    assert.equal(result.call_id, call.call_id);
  });

  it("does not replay failed assistant output", () => {
    const ctx = userContext();
    ctx.messages = [
      { role: "user", content: "first", timestamp: 0 },
      {
        role: "assistant",
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
        content: [
          {
            type: "thinking",
            thinking: "partial reasoning",
            thinkingSignature: JSON.stringify({
              type: "reasoning",
              id: "rs_failed",
              encrypted_content: "opaque",
              summary: [],
            }),
          },
          { type: "toolCall", id: "call_failed|fc_failed", name: "edit", arguments: {} },
        ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: "upstream failed",
        timestamp: 0,
      },
      { role: "user", content: "continue", timestamp: 0 },
    ] as Context["messages"];

    const p = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any);
    const input = p.input as any[];

    assert.equal(input.some((item) => item.id === "rs_failed"), false);
    assert.equal(input.some((item) => item.call_id === "call_failed"), false);
    assert.deepEqual(
      input.filter((item) => item.role === "user").map((item) => item.content[0].text),
      ["first", "continue"],
    );
  });

  it("drops legacy same-model reasoning when assistant text has no Responses item identity", () => {
    const reasoning = {
      type: "reasoning",
      id: "rs_legacy",
      encrypted_content: "opaque",
      summary: [],
    };
    const ctx = userContext();
    ctx.messages = [
      { role: "user", content: "first", timestamp: 0 },
      {
        role: "assistant",
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
        content: [
          { type: "thinking", thinking: "summary", thinkingSignature: JSON.stringify(reasoning) },
          { type: "text", text: "answer without identity" },
        ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 0,
      },
      { role: "user", content: "continue", timestamp: 0 },
    ] as Context["messages"];

    const input = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any).input as any[];

    assert.equal(input.some((item) => item.id === "rs_legacy"), false);
    assert.ok(input.some((item) => item.type === "message" && item.content[0].text === "answer without identity"));
  });

  it("preserves same-model reasoning and text item identities", () => {
    const reasoning = {
      type: "reasoning",
      id: "rs_same_model_text",
      encrypted_content: "opaque",
      summary: [],
    };
    const ctx = userContext();
    ctx.messages = [
      { role: "user", content: "first", timestamp: 0 },
      {
        role: "assistant",
        api: MODEL.api,
        provider: MODEL.provider,
        model: MODEL.id,
        content: [
          { type: "thinking", thinking: "summary", thinkingSignature: JSON.stringify(reasoning) },
          { type: "text", text: "answer", textSignature: JSON.stringify({ v: 1, id: "msg_same_model" }) },
        ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 0,
      },
      { role: "user", content: "continue", timestamp: 0 },
    ] as Context["messages"];

    const input = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any).input as any[];

    assert.deepEqual(input.find((item) => item.type === "reasoning"), reasoning);
    assert.equal(input.find((item) => item.type === "message")?.id, "msg_same_model");
  });

  it("preserves same-model encrypted reasoning and Responses item IDs", () => {
    const reasoning = {
      type: "reasoning",
      id: "rs_same_model",
      encrypted_content: "opaque",
      summary: [],
    };
    const toolId = "call_same|fc_same_model";
    const ctx = replayContext(
      { api: MODEL.api, provider: MODEL.provider, model: MODEL.id },
      JSON.stringify(reasoning),
      toolId,
    );

    const p = buildResponsesParams(MODEL, ctx, { reasoning: "high" } as any);
    const input = p.input as any[];
    const call = input.find((item) => item.type === "function_call");
    const result = input.find((item) => item.type === "function_call_output");

    assert.deepEqual(input.find((item) => item.type === "reasoning"), reasoning);
    assert.equal(call.id, "fc_same_model");
    assert.equal(result.call_id, call.call_id);
  });
});

// ---------- streamResponsesWith (live SSE fixture) ------------------------

describe("streamResponsesWith — live SSE fixture", () => {
  it("emits ordered thinking → toolcall events and finishes with toolUse", async () => {
    const cap: { path?: string; body?: unknown } = {};
    const stream = streamResponsesWith(
      fakeClient(SSE_TEXT, cap),
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    );
    const { events, final } = await collect(stream as any);
    const types = events.map((e) => e.type);

    // Lifecycle boundaries.
    assert.equal(types[0], "start");
    assert.ok(types.includes("thinking_start"));
    assert.ok(types.includes("thinking_delta"));
    assert.ok(types.includes("thinking_end"));
    assert.ok(types.includes("toolcall_start"));
    assert.ok(types.includes("toolcall_end"));
    assert.equal(types.at(-1), "done");

    // thinking precedes tool call.
    assert.ok(types.indexOf("thinking_start") < types.indexOf("toolcall_start"));

    // The POST targeted the /v1/responses path.
    assert.equal(cap.path, "inference/deployments/dep-gpt-5/v1/responses");

    assert.ok(final);
    assert.equal(final!.stopReason, "toolUse");
  });

  it("preserves the Responses message ID as a text signature", async () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_text"}}',
      'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_actual","type":"message","role":"assistant","content":[],"status":"in_progress"}}',
      'data: {"type":"response.output_text.delta","output_index":0,"delta":"ok"}',
      'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_actual","type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}],"status":"completed"}}',
      'data: {"type":"response.completed","response":{"id":"resp_text","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
      'data: [DONE]',
      '',
    ].join("\n\n");

    const { final } = await collect(streamResponsesWith(
      fakeClient(sse),
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);
    const text = final?.content.find((block) => block.type === "text") as any;

    assert.equal(text.text, "ok");
    assert.equal(text.textSignature, JSON.stringify({ v: 1, id: "msg_actual" }));
  });

  it("does not retry a detail-less failure", async () => {
    let attempts = 0;
    const client: ResponsesStreamClient = {
      async postStream() {
        attempts++;
        return sseJsonIterator(toStream(responseFailedSse()));
      },
    };

    const { events, final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);

    assert.equal(attempts, 1);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(final?.errorMessage, "Responses API failed without upstream details");
    assert.match(
      final?.rawStopReason ?? "",
      /^response_failed=\{"responseId":"resp_failed","status":"failed","model":"gpt-5","sequenceNumber":2,"outputItems":0,"outputTypes":\[\],"output":\[\],"eventFields":\["response","sequence_number","type"\],"responseFields":\["error","id","incomplete_details","model","output","status"\]\}; request=\{"deploymentId":"dep-gpt-5","resourceGroup":"default","inputItems":1,"tools":0,"requestBytes":\d+,"inputBytes":\d+,"toolSchemaBytes":2,"maxOutputTokens":16384,"reasoningEffort":"high"\}$/,
    );
  });

  it("keeps opaque response IDs out of the retry-classified error message", async () => {
    const responseId = "resp_example_failed";
    const { final } = await collect(streamResponsesWith(
      fakeClient(responseFailedSse([], [], { id: responseId })),
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);

    assert.equal(final?.errorMessage, "Responses API failed without upstream details");
    assert.equal(final?.errorMessage?.includes("520"), false);
    assert.match(final?.rawStopReason ?? "", new RegExp(responseId));
  });

  it("buffers a failed partial tool call without retrying", async () => {
    let attempts = 0;
    const client: ResponsesStreamClient = {
      async postStream() {
        attempts++;
        return sseJsonIterator(toStream(responseFailedSse([
          '{"type":"response.output_item.added","output_index":0,"item":{"id":"fc_partial","type":"function_call","call_id":"call_partial","name":"edit","arguments":"","status":"in_progress"}}',
          '{"type":"response.function_call_arguments.delta","output_index":0,"delta":"{}"}',
          '{"type":"response.output_item.done","output_index":0,"item":{"id":"fc_partial","type":"function_call","call_id":"call_partial","name":"edit","arguments":"{}","status":"completed"}}',
        ], [
          { id: "fc_partial", type: "function_call", status: "completed", call_id: "call_partial", name: "edit", arguments: "{}" },
        ])));
      },
    };

    const { events, final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);

    assert.equal(attempts, 1);
    assert.equal(events.filter((event) => event.type === "toolcall_start").length, 0);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(final?.errorMessage, "Responses API failed without upstream details");
    assert.match(final?.rawStopReason ?? "", /"name":"edit","argumentsBytes":2,"argumentsJson":true/);
  });

  it("reports sanitized output-item and request-size diagnostics", async () => {
    const secretArguments = '{"path":"secret.txt"}';
    const client: ResponsesStreamClient = {
      async postStream() {
        return sseJsonIterator(toStream(responseFailedSse([], [
          { id: "rs_partial", type: "reasoning", status: "completed", encrypted_content: "opaque", summary: [] },
          {
            id: "fc_partial",
            type: "function_call",
            status: "in_progress",
            call_id: "call_partial",
            name: "edit",
            arguments: secretArguments,
          },
        ])));
      },
    };

    const { final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);
    const diagnostic = final?.rawStopReason ?? "";

    assert.equal(final?.errorMessage, "Responses API failed without upstream details");
    assert.match(diagnostic, /"outputItems":2/);
    assert.match(diagnostic, /"type":"reasoning","id":"rs_partial","status":"completed","summaryItems":0,"encryptedContent":true/);
    assert.match(diagnostic, /"type":"function_call","id":"fc_partial","status":"in_progress","callId":"call_partial","name":"edit","argumentsBytes":21,"argumentsJson":true/);
    assert.match(diagnostic, /"inputBytes":\d+,"toolSchemaBytes":2/);
    assert.equal(diagnostic.includes(secretArguments), false);
    assert.equal(diagnostic.includes("opaque"), false);
  });

  it("reports sanitized content-filter and terminal-usage diagnostics", async () => {
    const client: ResponsesStreamClient = {
      async postStream() {
        return sseJsonIterator(toStream(responseFailedSse([], [], {
          service_tier: "default",
          content_filters: [
            {
              blocked: true,
              source_type: "completion",
              content_filter_results: {
                protected_material_code: {
                  detected: true,
                  filtered: true,
                  citation: { URL: "https://example.invalid/private", license: "private" },
                },
                violence: { filtered: false, severity: "safe" },
              },
              content_filter_raw: [{ action: "BLOCK", label: "TextCopyright", text: "secret content" }],
            },
          ],
          usage: {
            input_tokens: 123,
            output_tokens: 45,
            total_tokens: 168,
            output_tokens_details: { reasoning_tokens: 40 },
          },
        })));
      },
    };

    const { final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);
    const diagnostic = final?.rawStopReason ?? "";

    assert.equal(final?.errorMessage, "Responses API failed without upstream details");
    assert.match(diagnostic, /"serviceTier":"default"/);
    assert.match(diagnostic, /"contentFilters":\{"entries":1,"blocked":1,"sources":\["completion"\],"categories":\[\{"category":"protected_material_code","detected":true,"filtered":true\},\{"category":"violence","filtered":false,"severity":"safe"\}\],"raw":\[\{"action":"BLOCK","label":"TextCopyright"\}\]\}/);
    assert.match(diagnostic, /"terminalUsage":\{"inputTokens":123,"outputTokens":45,"totalTokens":168,"reasoningTokens":40\}/);
    assert.equal(diagnostic.includes("example.invalid"), false);
    assert.equal(diagnostic.includes("private"), false);
    assert.equal(diagnostic.includes("secret content"), false);
  });

  it("does not retry after meaningful output", async () => {
    let attempts = 0;
    const client: ResponsesStreamClient = {
      async postStream() {
        attempts++;
        return sseJsonIterator(toStream(responseFailedSse([
          '{"type":"response.output_item.added","output_index":0,"item":{"id":"msg_failed","type":"message","content":[]}}',
          '{"type":"response.output_text.delta","output_index":0,"delta":"partial"}',
        ])));
      },
    };

    const { events, final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);

    assert.equal(attempts, 1);
    assert.ok(events.some((event) => event.type === "text_delta"));
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(final?.errorMessage, "Responses API failed without upstream details");
    assert.match(final?.rawStopReason ?? "", /^response_failed=/);
  });

  it("does not retry a structured failure", async () => {
    let attempts = 0;
    const client: ResponsesStreamClient = {
      async postStream() {
        attempts++;
        return sseJsonIterator(toStream([
          'data: {"type":"response.created","response":{"id":"resp_invalid"}}',
          'data: {"type":"response.failed","response":{"id":"resp_invalid","status":"failed","error":{"code":"invalid_request","message":"invalid input"}}}',
          "data: [DONE]",
          "",
        ].join("\n\n")));
      },
    };

    const { events, final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    ) as any);

    assert.equal(attempts, 1);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(final?.errorMessage, "invalid_request: invalid input");
  });

  it("does not retry when the request is aborted", async () => {
    let attempts = 0;
    const ac = new AbortController();
    const client: ResponsesStreamClient = {
      async postStream() {
        attempts++;
        ac.abort();
        return sseJsonIterator(toStream(responseFailedSse()));
      },
    };

    const { events, final } = await collect(streamResponsesWith(
      client,
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high", signal: ac.signal } as any,
    ) as any);

    assert.equal(attempts, 1);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(final?.stopReason, "aborted");
  });

  it("applies the provider payload hook before posting", async () => {
    const cap: { body?: unknown } = {};
    const context = replayContext(
      { api: MODEL.api, provider: MODEL.provider, model: MODEL.id },
      "",
      "call_missing|fc_missing",
    );
    context.messages = context.messages.filter((message) => message.role !== "toolResult");

    const stream = streamResponsesWith(
      fakeClient(SSE_TEXT, cap),
      "dep-gpt-5",
      "default",
      MODEL,
      context,
      {
        reasoning: "high",
        onPayload(payload: any) {
          const call = payload.input.find((item: any) => item.type === "function_call");
          payload.input.push({ type: "function_call_output", call_id: call.call_id, output: "missing output repaired" });
          return payload;
        },
      } as any,
    );
    await collect(stream as any);

    const input = (cap.body as any).input as any[];
    const call = input.find((item) => item.type === "function_call");
    const output = input.find((item) => item.type === "function_call_output");
    assert.equal(output.call_id, call.call_id);
    assert.equal(output.output, "missing output repaired");
  });

  it("preserves encrypted reasoning in thinkingSignature and parses the tool call", async () => {
    const stream = streamResponsesWith(
      fakeClient(SSE_TEXT),
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high" } as any,
    );
    const { final } = await collect(stream as any);
    assert.ok(final);

    const thinking = final!.content.find((b) => b.type === "thinking") as ThinkingContent | undefined;
    assert.ok(thinking, "thinking block present");
    assert.ok(thinking!.thinkingSignature, "thinkingSignature present for replay");
    // The signature is the full reasoning item as JSON, carrying encrypted_content.
    const parsed = JSON.parse(thinking!.thinkingSignature!);
    assert.equal(parsed.type, "reasoning");
    assert.ok(parsed.encrypted_content, "encrypted_content preserved in signature");

    const toolCall = final!.content.find((b) => b.type === "toolCall") as ToolCall | undefined;
    assert.ok(toolCall, "tool call present");
    assert.equal(toolCall!.name, "calc");
    assert.deepEqual(toolCall!.arguments, { a: 17, b: 23 });
    // Tool-call id uses the call_id|fc_itemId encoding for reasoning pairing.
    assert.ok(toolCall!.id.includes("|"), "tool id carries call_id|fc_ pairing");

    // Usage populated from response.completed.
    assert.ok(final!.usage.output > 0);
  });

  it("aborts cleanly when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const stream = streamResponsesWith(
      fakeClient(SSE_TEXT),
      "dep-gpt-5",
      "default",
      MODEL,
      userContext(),
      { reasoning: "high", signal: ac.signal } as any,
    );
    const { events, final } = await collect(stream as any);
    assert.equal(events.at(-1)?.type, "error");
    assert.equal(final!.stopReason, "aborted");
  });
});
