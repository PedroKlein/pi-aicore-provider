// Tests for roam/core/orchestration.ts — request body construction and
// embedded-error detection (the empty-reply bug on gpt-5.5:high).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCompletionPostRequest,
  completionPath,
  extractChunkError,
  extractResponseError,
  getChunkFinishReason,
  getChunkRequestId,
  getChunkTokenUsage,
  getContent,
  getDeltaContent,
  getDeltaReasoningContent,
  getDeltaToolCalls,
  getFinishReason,
  getReasoningContent,
  getRequestId,
  getToolCalls,
  getTokenUsage,
  type CompletionPostResponse,
  type CompletionPostResponseStreaming,
  type OrchestrationModuleConfig,
} from "../roam/core/orchestration.ts";

const CFG: OrchestrationModuleConfig = {
  promptTemplating: {
    model: { name: "gpt-5-mini", params: { max_tokens: 4096 } },
    prompt: { template: [] },
  },
};

describe("buildCompletionPostRequest", () => {
  it("merges request.messages into prompt.template", () => {
    const body = buildCompletionPostRequest(
      CFG,
      {
        messagesHistory: [{ role: "system", content: "sys" }],
        messages: [{ role: "user", content: "hi" }],
      },
      false,
    );
    const modules = (body as any).config.modules;
    assert.deepEqual(modules.prompt_templating.prompt.template, [
      { role: "user", content: "hi" },
    ]);
    assert.deepEqual((body as any).messages_history, [{ role: "system", content: "sys" }]);
    assert.equal((body as any).config.stream, undefined);
  });

  it("adds stream flag + stream_options.include_usage when stream=true", () => {
    const body = buildCompletionPostRequest(
      CFG,
      { messagesHistory: [], messages: [{ role: "user", content: "x" }] },
      true,
    );
    const cfg = (body as any).config;
    assert.deepEqual(cfg.stream, { enabled: true });
    assert.deepEqual(
      cfg.modules.prompt_templating.model.params.stream_options,
      { include_usage: true },
    );
  });

  it("preserves existing model params", () => {
    const cfg: OrchestrationModuleConfig = {
      promptTemplating: {
        model: {
          name: "gpt-5.5",
          params: { max_tokens: 16384, reasoning_effort: "high" },
        },
        prompt: { template: [] },
      },
    };
    const body = buildCompletionPostRequest(
      cfg,
      { messagesHistory: [], messages: [{ role: "user", content: "x" }] },
      true,
    );
    const params = (body as any).config.modules.prompt_templating.model.params;
    assert.equal(params.max_tokens, 16384);
    assert.equal(params.reasoning_effort, "high");
    assert.deepEqual(params.stream_options, { include_usage: true });
  });
});

describe("completionPath", () => {
  it("encodes the deployment id and returns the /v2/completion path", () => {
    assert.equal(
      completionPath("dep-abc-123"),
      "inference/deployments/dep-abc-123/v2/completion",
    );
  });
});

describe("response accessors (non-stream)", () => {
  const resp: CompletionPostResponse = {
    request_id: "req-1",
    final_result: {
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "hello",
            reasoning_content: [{ content: "thought" }],
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 2 },
      },
    },
  };

  it("getContent / getReasoningContent / getToolCalls / getFinishReason / getRequestId / getTokenUsage", () => {
    assert.equal(getContent(resp), "hello");
    assert.deepEqual(getReasoningContent(resp), [{ content: "thought" }]);
    assert.deepEqual(getToolCalls(resp), [
      { id: "call_1", function: { name: "bash", arguments: "{}" } },
    ]);
    assert.equal(getFinishReason(resp), "stop");
    assert.equal(getRequestId(resp), "req-1");
    assert.equal(getTokenUsage(resp)?.prompt_tokens, 10);
  });
});

describe("streaming chunk accessors", () => {
  it("reads delta.content / delta.reasoning_content / delta.tool_calls", () => {
    const chunk: CompletionPostResponseStreaming = {
      request_id: "r",
      final_result: {
        choices: [
          {
            index: 0,
            delta: {
              content: "he",
              reasoning_content: [{ content: "th" }],
              tool_calls: [{ index: 0, id: "c", function: { name: "bash", arguments: "" } }],
            },
          },
        ],
      },
    };
    assert.equal(getDeltaContent(chunk), "he");
    assert.deepEqual(getDeltaReasoningContent(chunk), [{ content: "th" }]);
    assert.equal(getDeltaToolCalls(chunk)?.[0]?.id, "c");
  });

  it("latches usage / finish_reason / request_id when present", () => {
    const chunk: CompletionPostResponseStreaming = {
      request_id: "req-9",
      final_result: {
        choices: [{ index: 0, finish_reason: "stop", delta: { content: "" } }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    };
    assert.equal(getChunkFinishReason(chunk), "stop");
    assert.equal(getChunkRequestId(chunk), "req-9");
    assert.equal(getChunkTokenUsage(chunk)?.completion_tokens, 2);
  });

  it("handles orchestration_result as a fallback choices path", () => {
    const chunk: any = {
      orchestration_result: {
        choices: [{ index: 0, delta: { content: "hi" } }],
      },
    };
    assert.equal(getDeltaContent(chunk), "hi");
  });
});

describe("extractChunkError / extractResponseError", () => {
  it("surfaces the orchestration LLM Module error verbatim", () => {
    // Real error from the tenant when calling gpt-5.5:high with tools.
    const chunk = {
      error: {
        request_id: "abc",
        code: 400,
        message:
          "400 - LLM Module: Function tools with reasoning_effort are not supported for gpt-5.5 in /v1/chat/completions. Please use /v1/responses instead.",
        location: "LLM Module",
      },
    };
    const err = extractChunkError(chunk);
    assert.ok(err instanceof Error);
    assert.match(err!.message, /400 LLM Module/);
    assert.match(err!.message, /Function tools with reasoning_effort/);
  });

  it("returns undefined when no error field present", () => {
    assert.equal(extractChunkError({ final_result: { choices: [] } }), undefined);
    assert.equal(extractChunkError({}), undefined);
    assert.equal(extractChunkError(null), undefined);
    assert.equal(extractChunkError(undefined), undefined);
    assert.equal(extractChunkError("not-an-object"), undefined);
  });

  it("extractResponseError handles the same shape on non-stream", () => {
    const resp = { error: { code: 500, message: "boom" } };
    const err = extractResponseError(resp);
    assert.ok(err instanceof Error);
    assert.match(err!.message, /500/);
    assert.match(err!.message, /boom/);
  });
});

// ---------- data-protection module tripwire -------------------------------
//
// The Responses API path (docs/responses-api.md) CANNOT use SAP's
// orchestration-only modules (content filtering, PII masking, grounding,
// translation, fallback). Today the provider enables NONE of them on either
// path, so there is no data-handling divergence. This test fails the build if
// someone later adds ANY module to the orchestration body without reconciling
// the Responses path — forcing a conscious decision + doc update.
//
// Design: this is an ALLOW-LIST guard, not a deny-list. It asserts the module
// set is exactly {prompt_templating}, so it trips on any new module regardless
// of name (no string deny-list to drift). The expected set is intentionally
// hard-coded HERE, independent of roam/core/orchestration.ts — importing it would let
// a src change silently update the expectation and defeat the tripwire.

describe("orchestration module guard (Responses reconciliation tripwire)", () => {
  for (const stream of [false, true]) {
    it(`emits only prompt_templating in config.modules (stream=${stream})`, () => {
      const body = buildCompletionPostRequest(
        CFG,
        { messagesHistory: [], messages: [{ role: "user", content: "hi" }] },
        stream,
      );
      const modules = (body as any).config.modules as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(modules).sort(),
        ["prompt_templating"],
        "orchestration body must emit only prompt_templating. Adding any module " +
          "(content_filter / data_masking / grounding / translation / fallback / …) " +
          "means it will NOT apply to OpenAI thinking (Responses) turns — reconcile " +
          "the Responses path and update docs/responses-api.md 'Accepted tradeoffs' " +
          "before doing so, then update this expected set deliberately.",
      );
    });
  }
});
