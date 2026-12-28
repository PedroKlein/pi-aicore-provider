// Tests for roam/core/errors.ts.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { classifyError, maybeNormalizeOverflowMessage } from "../roam/core/errors.ts";

function errMsg(errorMessage: string, provider = "sap-ai-core"): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "sap-ai-core" as any,
    provider: provider as any,
    model: "any",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

describe("classifyError", () => {
  it("identifies AI Core overflow via 'prompt is too long' (Anthropic path)", () => {
    const r = classifyError("400 - LLM Module: prompt is too long: 213462 tokens > 200000 maximum");
    assert.equal(r.kind, "overflow");
  });

  it("identifies OpenAI overflow phrasing", () => {
    const r = classifyError("The prompt exceeds the model's maximum context length of 128000 tokens");
    assert.equal(r.kind, "overflow");
  });

  it("classifies 401 as auth", () => {
    assert.equal(classifyError("Something something Unauthorized").kind, "auth");
    assert.equal(classifyError("upstream said 401", 401).kind, "auth");
  });

  it("classifies 429 as rate-limit", () => {
    assert.equal(classifyError("rate limit exceeded").kind, "rate-limit");
    assert.equal(classifyError("hit throughput cap", 429).kind, "rate-limit");
  });

  it("falls back to 'other' for unrecognized errors", () => {
    assert.equal(classifyError("Random 500 from upstream", 500).kind, "other");
  });
});

describe("maybeNormalizeOverflowMessage", () => {
  it("rewrites our provider's overflow errors with the context_length_exceeded prefix", () => {
    const msg = errMsg("400 - LLM Module: prompt is too long: 213462 tokens > 200000 maximum");
    const patched = maybeNormalizeOverflowMessage(msg);
    assert.ok(patched);
    assert.match(patched!.message.errorMessage!, /^context_length_exceeded: /);
  });

  it("is idempotent — already-prefixed messages pass through", () => {
    const msg = errMsg("context_length_exceeded: prompt is too long");
    assert.equal(maybeNormalizeOverflowMessage(msg), undefined);
  });

  it("leaves other providers' errors alone", () => {
    const msg = errMsg("prompt is too long", "anthropic");
    assert.equal(maybeNormalizeOverflowMessage(msg), undefined);
  });

  it("does not rewrite auth errors", () => {
    const msg = errMsg("401 unauthorized");
    assert.equal(maybeNormalizeOverflowMessage(msg), undefined);
  });

  it("does not rewrite rate-limit errors", () => {
    const msg = errMsg("429 too many requests");
    assert.equal(maybeNormalizeOverflowMessage(msg), undefined);
  });

  it("returns undefined when stopReason is not 'error'", () => {
    const msg = { ...errMsg("prompt is too long"), stopReason: "stop" as const };
    assert.equal(maybeNormalizeOverflowMessage(msg), undefined);
  });
});
