// Tests for roam/core/responses.ts — the Responses API wire builder + non-stream
// parser. The parser fixture is a real (compacted) /v1/responses body captured
// from gpt-5 on the live tenant.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { PROVIDER_ID, SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import {
  buildResponsesRequest,
  extractResponsesError,
  getFunctionCalls,
  getIncompleteReason,
  getMessageText,
  getReasoningBlocks,
  getResponsesId,
  getResponsesUsage,
  responsesPath,
  toResponsesInput,
  toResponsesTools,
  type ResponsesResponse,
} from "../roam/core/responses.ts";

const NONSTREAM = JSON.parse(
  readFileSync(new URL("./fixtures/responses-nonstream.json", import.meta.url), "utf8"),
) as ResponsesResponse;

// ---------- request builder ----------------------------------------------

describe("buildResponsesRequest", () => {
  it("emits max_output_tokens (never max_tokens) and store:false", () => {
    const req = buildResponsesRequest({
      model: "gpt-5.5",
      input: [{ role: "user", content: "hi" }],
      maxOutputTokens: 4096,
      stream: false,
    });
    assert.equal((req as any).max_tokens, undefined);
    assert.equal(req.max_output_tokens, 4096);
    assert.equal(req.store, false);
    assert.equal(req.model, "gpt-5.5");
  });

  it("maps thinkingLevel → reasoning.effort with summary:auto + encrypted include", () => {
    const req = buildResponsesRequest({
      model: "gpt-5.5",
      input: [],
      thinkingLevel: "high",
      maxOutputTokens: 4096,
      stream: false,
    });
    assert.deepEqual(req.reasoning, { effort: "high", summary: "auto" });
    assert.deepEqual(req.include, ["reasoning.encrypted_content"]);
  });

  it("downgrades xhigh/max to high (SAP has no effort above high)", () => {
    for (const level of ["xhigh", "max"] as const) {
      const req = buildResponsesRequest({ model: "m", input: [], thinkingLevel: level, maxOutputTokens: 100, stream: false });
      assert.equal(req.reasoning?.effort, "high");
    }
  });

  it("boosts max_output_tokens to the reasoning floor when thinking is on", () => {
    const req = buildResponsesRequest({ model: "m", input: [], thinkingLevel: "medium", maxOutputTokens: 500, stream: false });
    assert.equal(req.max_output_tokens, 16_384);
    // …but respects a caller budget that already exceeds the floor.
    const big = buildResponsesRequest({ model: "m", input: [], thinkingLevel: "medium", maxOutputTokens: 32_000, stream: false });
    assert.equal(big.max_output_tokens, 32_000);
  });

  it("omits reasoning/include when no thinking level is set", () => {
    const req = buildResponsesRequest({ model: "m", input: [], maxOutputTokens: 100, stream: false });
    assert.equal(req.reasoning, undefined);
    assert.equal(req.include, undefined);
  });

  it("sets stream:true only when requested", () => {
    assert.equal(buildResponsesRequest({ model: "m", input: [], maxOutputTokens: 1, stream: true }).stream, true);
    assert.equal(buildResponsesRequest({ model: "m", input: [], maxOutputTokens: 1, stream: false }).stream, undefined);
  });
});

describe("toResponsesTools", () => {
  it("flattens pi tools to {type:function,name,parameters}", () => {
    const tools = toResponsesTools([
      { name: "calc", description: "Multiply", parameters: { type: "object" } } as any,
    ]);
    assert.deepEqual(tools, [
      { type: "function", name: "calc", description: "Multiply", parameters: { type: "object" } },
    ]);
  });

  it("returns undefined for empty/absent tool lists", () => {
    assert.equal(toResponsesTools(undefined), undefined);
    assert.equal(toResponsesTools([]), undefined);
  });
});

// ---------- non-stream parser --------------------------------------------

describe("Responses non-stream parser (live fixture)", () => {
  it("extracts the reasoning block with its encrypted_content and summary", () => {
    const blocks = getReasoningBlocks(NONSTREAM);
    assert.equal(blocks.length, 1);
    assert.ok(blocks[0]!.encryptedContent && blocks[0]!.encryptedContent.length > 0);
    assert.match(blocks[0]!.summaryText, /calc tool/i);
  });

  it("extracts the function_call with call_id, name, and raw JSON arguments", () => {
    const calls = getFunctionCalls(NONSTREAM);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.name, "calc");
    assert.equal(calls[0]!.callId, "call_example001");
    assert.deepEqual(JSON.parse(calls[0]!.arguments), { a: 17, b: 23 });
  });

  it("has no message text on a tool-only turn", () => {
    assert.equal(getMessageText(NONSTREAM), "");
  });

  it("normalizes usage (input net of cache, output, reasoning tokens)", () => {
    const u = getResponsesUsage(NONSTREAM)!;
    assert.equal(u.input, 58);
    assert.equal(u.output, 187);
    assert.equal(u.reasoningTokens, 128);
    assert.equal(u.totalTokens, 245);
  });

  it("exposes the response id", () => {
    assert.equal(getResponsesId(NONSTREAM), NONSTREAM.id);
  });

  it("reports no incomplete reason for a completed response", () => {
    assert.equal(getIncompleteReason(NONSTREAM), undefined);
  });
});

describe("Responses message + error + status parsing", () => {
  it("concatenates output_text parts from message items", () => {
    const resp: ResponsesResponse = {
      status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "17 × 23 = " }, { type: "output_text", text: "391" }] },
      ],
    };
    assert.equal(getMessageText(resp), "17 × 23 = 391");
  });

  it("maps incomplete status to a length hint", () => {
    const resp: ResponsesResponse = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
    assert.equal(getIncompleteReason(resp), "max_output_tokens");
  });

  it("surfaces a non-null error field, ignores null", () => {
    assert.equal(extractResponsesError({ error: null }), undefined);
    const e = extractResponsesError({ error: { message: "bad request", code: 400 } });
    assert.match(e!.message, /Responses API error: 400: bad request/);
  });
});

describe("toResponsesInput", () => {
  it("sends the images of a tool result to a model with vision only", () => {
    const context: Parameters<typeof toResponsesInput>[0] = {
      messages: [
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "see",
          content: [{ type: "text", text: "drawn" }, { type: "image", data: "AAA", mimeType: "image/png" }],
          isError: false,
          timestamp: 0,
        },
      ],
    };
    const model = { provider: "sap-aicore", api: "sap-aicore", id: "vision" };
    const output = (input: ("text" | "image")[]) =>
      (toResponsesInput(context, { ...model, input })[0] as { output: unknown }).output;
    assert.deepEqual(output(["text", "image"]), [
      { type: "input_text", text: "drawn\n[image: image/png]" },
      { type: "input_image", detail: "auto", image_url: "data:image/png;base64,AAA" },
    ]);
    assert.equal(output(["text"]), "drawn\n[image: image/png]");
  });

  it("strips foreign Gemini signatures from paired tool-call IDs", () => {
    const signedId = `call_1__sig_${"opaque+/".repeat(20)}=`;
    const input = toResponsesInput({
      messages: [
        { role: "user", content: "Multiply", timestamp: 0 },
        {
          role: "assistant",
          provider: PROVIDER_ID,
          api: SAP_AI_CORE_API,
          model: "gemini",
          content: [{ type: "toolCall", id: signedId, name: "multiply", arguments: {} }],
          stopReason: "toolUse",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: 0,
        },
        { role: "toolResult", toolCallId: signedId, toolName: "multiply", content: [{ type: "text", text: "391" }], isError: false, timestamp: 0 },
      ],
    }, { provider: PROVIDER_ID, api: SAP_AI_CORE_API, id: "gpt-5.5" }) as { call_id?: string }[];
    const callIds = input.flatMap((item) => (item.call_id ? [item.call_id] : []));
    assert.deepEqual(callIds, ["call_1", "call_1"]);
  });

  it("keeps leading system item frozen and emits mid-conversation system deltas inline", () => {
    const input = toResponsesInput({
      messages: [
        { role: "system", content: "base prompt", timestamp: 0 },
        { role: "user", content: "hi", timestamp: 1 },
        { role: "system", content: "", sections: { plan: "step 1" }, timestamp: 2 },
        { role: "user", content: "go", timestamp: 3 },
      ],
    }) as { role?: string; content?: string }[];
    assert.deepEqual(input.map((item) => item.role), ["system", "user", "system", "user"]);
    assert.equal(input[0]!.content, "base prompt");
    assert.match(input[2]!.content ?? "", /Updated system prompt section "plan":\n\nstep 1/);
  });
});

describe("responsesPath", () => {
  it("builds the deployment-scoped /v1/responses path", () => {
    assert.equal(responsesPath("dep-gpt-5-5"), "inference/deployments/dep-gpt-5-5/v1/responses");
  });
  it("url-encodes the deployment id", () => {
    assert.equal(responsesPath("a/b"), "inference/deployments/a%2Fb/v1/responses");
  });
});
