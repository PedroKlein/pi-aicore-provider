// Tests for roam/core/messages.ts.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeContext,
  type AssistantMessage,
  type Context,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  normalizeToolCallId,
  resolveContextTools,
  sanitizeSurrogates,
  splitHistory,
  toOrchestrationChatMessage,
} from "../roam/core/messages.ts";

const now = 1_700_000_000_000;

// ---------- sanitizeSurrogates -------------------------------------------

describe("sanitizeSurrogates", () => {
  it("replaces lone high surrogate with U+FFFD", () => {
    assert.equal(sanitizeSurrogates("a\uD800b"), "a\uFFFDb");
  });

  it("replaces lone low surrogate with U+FFFD", () => {
    assert.equal(sanitizeSurrogates("a\uDC00b"), "a\uFFFDb");
  });

  it("preserves properly paired surrogates (emoji)", () => {
    // 🚀 = U+1F680 = \uD83D\uDE80
    assert.equal(sanitizeSurrogates("\uD83D\uDE80"), "\uD83D\uDE80");
  });

  it("is a no-op for plain ASCII", () => {
    assert.equal(sanitizeSurrogates("hello world"), "hello world");
  });
});

// ---------- user messages ------------------------------------------------

describe("toOrchestrationChatMessage — user", () => {
  it("plain text string content stays a string", () => {
    const msg: UserMessage = { role: "user", content: "hi", timestamp: now };
    const out = toOrchestrationChatMessage(msg);
    assert.equal(out.role, "user");
    assert.equal(out.content, "hi");
  });

  it("array content maps text + image blocks in order", () => {
    const msg: UserMessage = {
      role: "user",
      content: [
        { type: "text", text: "check this out" },
        { type: "image", data: "AAA", mimeType: "image/png" },
      ],
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg) as { content: any[] };
    assert.equal(out.content[0].type, "text");
    assert.equal(out.content[0].text, "check this out");
    assert.equal(out.content[1].type, "image_url");
    assert.equal(out.content[1].image_url.url, "data:image/png;base64,AAA");
  });

  it("sanitizes surrogates in text", () => {
    const msg: UserMessage = { role: "user", content: "bad\uD800end", timestamp: now };
    const out = toOrchestrationChatMessage(msg);
    assert.equal(out.content, "bad\uFFFDend");
  });

  it("drops empty/whitespace text items from array content", () => {
    // Regression: SAP AI Core rejects { type: 'text', text: '' } with
    // "Content type is 'text', but 'text' is missing" (400).
    const msg: UserMessage = {
      role: "user",
      content: [
        { type: "text", text: "" },
        { type: "image", data: "AAA", mimeType: "image/png" },
        { type: "text", text: "   " },
        { type: "text", text: "real" },
      ],
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg) as { content: any[] };
    // Only the image and the real text survive, in order.
    assert.equal(out.content.length, 2);
    assert.equal(out.content[0].type, "image_url");
    assert.equal(out.content[1].type, "text");
    assert.equal(out.content[1].text, "real");
  });

  it("collapses all-empty array content to a single space string", () => {
    const msg: UserMessage = {
      role: "user",
      content: [
        { type: "text", text: "" },
        { type: "text", text: "   " },
      ],
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg);
    assert.equal(out.content, " ");
  });
});

// ---------- assistant messages -------------------------------------------

function assistantWith(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "sap-ai-core" as any,
    provider: "sap-ai-core",
    model: "claude-4.5-sonnet",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: now,
  };
}

describe("signed tool-call history", () => {
  const prefix = `call_${"x".repeat(80)}+`;
  const signature = `${"opaque+/".repeat(20)}=`;
  const signedId = `${prefix}__sig_${signature}`;

  it("reassembles split thoughtSignature on same-model replay and pairs the tool result", () => {
    const assistant = assistantWith([
      { type: "toolCall", id: "vertex_tool_1", thoughtSignature: signature, name: "multiply", arguments: { a: 17, b: 23 } },
    ]);
    const context: Context = {
      messages: [
        { role: "user", content: "Multiply", timestamp: now },
        assistant,
        { role: "toolResult", toolCallId: "vertex_tool_1", toolName: "multiply", content: [{ type: "text", text: "391" }], isError: false, timestamp: now },
        { role: "user", content: "Thanks", timestamp: now },
      ],
    };
    const target = { provider: assistant.provider, api: assistant.api, id: assistant.model };
    const { messagesHistory } = splitHistory(context, target);
    const call = messagesHistory.find((message) => message.role === "assistant");
    const result = messagesHistory.find((message) => message.role === "tool");
    assert.equal(call?.tool_calls?.[0]?.id, `vertex_tool_1__sig_${signature}`);
    assert.equal(result?.tool_call_id, `vertex_tool_1__sig_${signature}`);
  });

  it("still replays legacy unsplit signed IDs verbatim on same-model replay", () => {
    const assistant = assistantWith([
      { type: "toolCall", id: signedId, name: "multiply", arguments: { a: 17, b: 23 } },
    ]);
    const context: Context = {
      messages: [
        { role: "user", content: "Multiply", timestamp: now },
        assistant,
        { role: "toolResult", toolCallId: signedId, toolName: "multiply", content: [{ type: "text", text: "391" }], isError: false, timestamp: now },
        { role: "user", content: "Thanks", timestamp: now },
      ],
    };
    const target = { provider: assistant.provider, api: assistant.api, id: assistant.model };
    const { messagesHistory } = splitHistory(context, target);
    const call = messagesHistory.find((message) => message.role === "assistant");
    const result = messagesHistory.find((message) => message.role === "tool");
    assert.equal(call?.tool_calls?.[0]?.id, signedId);
    assert.equal(result?.tool_call_id, signedId);
  });

  for (const changed of ["provider", "api", "id"] as const) {
    it(`removes foreign split thoughtSignature and preserves pairing when ${changed} changes`, () => {
      const assistant = assistantWith([
        { type: "toolCall", id: prefix, thoughtSignature: signature, name: "multiply", arguments: { a: 17, b: 23 } },
      ]);
      const context: Context = {
        messages: [
          { role: "user", content: "Multiply", timestamp: now },
          assistant,
          { role: "toolResult", toolCallId: prefix, toolName: "multiply", content: [{ type: "text", text: "391" }], isError: false, timestamp: now },
          { role: "user", content: "Thanks", timestamp: now },
        ],
      };
      const target = { provider: assistant.provider, api: assistant.api, id: assistant.model, [changed]: "different" };
      const { messagesHistory } = splitHistory(context, target);
      const call = messagesHistory.find((message) => message.role === "assistant");
      const result = messagesHistory.find((message) => message.role === "tool");
      assert.equal(call?.tool_calls?.[0]?.id, normalizeToolCallId(prefix));
      assert.equal(result?.tool_call_id, call?.tool_calls?.[0]?.id);
    });

    it(`removes foreign signatures and preserves pairing when ${changed} changes`, () => {
      const assistant = assistantWith([
        { type: "toolCall", id: signedId, name: "multiply", arguments: { a: 17, b: 23 } },
      ]);
      const context: Context = {
        messages: [
          { role: "user", content: "Multiply", timestamp: now },
          assistant,
          { role: "toolResult", toolCallId: signedId, toolName: "multiply", content: [{ type: "text", text: "391" }], isError: false, timestamp: now },
          { role: "user", content: "Thanks", timestamp: now },
        ],
      };
      const before = JSON.stringify(context);
      const target = { provider: assistant.provider, api: assistant.api, id: assistant.model, [changed]: "different" };
      const { messagesHistory } = splitHistory(context, target);
      const call = messagesHistory.find((message) => message.role === "assistant");
      const result = messagesHistory.find((message) => message.role === "tool");
      assert.equal(call?.tool_calls?.[0]?.id, normalizeToolCallId(prefix));
      assert.equal(result?.tool_call_id, call?.tool_calls?.[0]?.id);
      assert.equal(JSON.stringify(context), before, "Conversion must not mutate the transcript");
    });
  }
});

describe("tool calls Gemini did not sign", () => {
  const claude = assistantWith([
    { type: "toolCall", id: "toolu_1", name: "bash", arguments: {} },
    { type: "toolCall", id: "toolu_2", name: "bash", arguments: {} },
  ]);
  const messages: Context["messages"] = [
    { role: "user", content: "List the files", timestamp: now },
    claude,
    ...["toolu_1", "toolu_2"].map((toolCallId) => ({
      role: "toolResult" as const, toolCallId, toolName: "bash", content: [{ type: "text" as const, text: "a.txt" }], isError: false, timestamp: now,
    })),
  ];
  const wireIds = (id: string, from: Context["messages"] = messages) => {
    const wire = splitHistory({ messages: from }, { provider: claude.provider, api: claude.api, id });
    const all = [...wire.messagesHistory, ...wire.messages];
    return {
      calls: all.flatMap((message) => (message.role === "assistant" ? message.tool_calls ?? [] : [])).map((call) => call.id),
      results: all.flatMap((message) => (message.role === "tool" ? [message.tool_call_id] : [])),
    };
  };

  it("carry Google's skip signature on the first call of a step, results paired", () => {
    const expected = ["toolu_1__sig_skip_thought_signature_validator", "toolu_2"];
    assert.deepEqual(wireIds("gemini-4-neon"), { calls: expected, results: expected });
  });

  it("stay as they are for other models", () => {
    const expected = ["toolu_1", "toolu_2"];
    assert.deepEqual(wireIds("claude-5.5-sonnet"), { calls: expected, results: expected });
  });

  it("leave Gemini's own signature alone", () => {
    const gemini = {
      ...claude,
      model: "gemini-4-neon",
      content: [{ type: "toolCall" as const, id: "vertex_tool_1", thoughtSignature: "real", name: "bash", arguments: {} }],
    };
    assert.deepEqual(wireIds("gemini-4-neon", [messages[0]!, gemini]).calls, ["vertex_tool_1__sig_real"]);
  });
});

describe("unfinished replies", () => {
  for (const stopReason of ["aborted", "error"] as const) {
    it(`leaves out a reply that ended as ${stopReason}, with its unanswered tool call`, () => {
      const { messagesHistory, messages } = splitHistory({
        messages: [
          { role: "user", content: "List the files", timestamp: now },
          {
            ...assistantWith([
              { type: "text", text: "Let me look." },
              { type: "toolCall", id: "toolu_1", name: "bash", arguments: {} },
            ]),
            stopReason,
          },
          { role: "user", content: "Continue", timestamp: now },
        ],
      });
      assert.deepEqual(messagesHistory, [{ role: "user", content: "List the files" }]);
      assert.deepEqual(messages, [{ role: "user", content: "Continue" }]);
    });
  }
});

describe("toOrchestrationChatMessage — assistant", () => {
  it("single text block becomes a plain string content", () => {
    const msg = assistantWith([{ type: "text", text: "the answer is 42" }]);
    const out = toOrchestrationChatMessage(msg) as { content: unknown };
    assert.equal(out.content, "the answer is 42");
  });

  it("thinking block maps to reasoning_content with signature", () => {
    const msg = assistantWith([
      { type: "thinking", thinking: "let me think…", thinkingSignature: "sig-1" },
      { type: "text", text: "hi" },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    assert.deepEqual(out.reasoning_content, [
      { content: "let me think…", signature: "sig-1" },
    ]);
  });

  it("tool call maps to tool_calls with JSON-serialized arguments", () => {
    const msg = assistantWith([
      { type: "toolCall", id: "call_1", name: "get_weather", arguments: { city: "Berlin" } },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    assert.deepEqual(out.tool_calls, [
      {
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: JSON.stringify({ city: "Berlin" }) },
      },
    ]);
  });

  it("omits an empty text block when an assistant turn also has tool_calls", () => {
    // Regression: an assistant turn carrying an empty text block plus a tool
    // call used to serialize content as [{ type: 'text', text: '' }], which
    // SAP AI Core rejects (400 "text is missing"). The empty block must be
    // dropped; content is then omitted entirely (tool_calls satisfy the API).
    const msg = assistantWith([
      { type: "text", text: "" },
      { type: "toolCall", id: "c1", name: "search", arguments: { q: "?" } },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    assert.equal(out.content, undefined);
    assert.equal(out.tool_calls?.length, 1);
  });

  it("coerces non-string empty text before filtering a tool-call turn", () => {
    const msg = assistantWith([
      { type: "text", text: null } as any,
      { type: "toolCall", id: "c1", name: "search", arguments: { q: "?" } },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    assert.equal(out.content, undefined);
    assert.equal(out.tool_calls?.length, 1);
  });

  it("drops empty text blocks but keeps real ones in a multi-text turn", () => {
    const msg = assistantWith([
      { type: "text", text: "first" },
      { type: "text", text: "   " },
      { type: "text", text: "second" },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    // Two real blocks remain; whitespace-only block removed. (More than one
    // block → array form, not collapsed to string.)
    assert.ok(Array.isArray(out.content));
    assert.deepEqual(out.content.map((b: any) => b.text), ["first", "second"]);
  });

  it("collapses to a plain string when only one text block survives filtering", () => {
    const msg = assistantWith([
      { type: "text", text: "" },
      { type: "text", text: "only real one" },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    assert.equal(out.content, "only real one");
  });

  it("mixed text + thinking + tool blocks land in the right slots", () => {
    const msg = assistantWith([
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "here you go:" },
      { type: "toolCall", id: "c1", name: "search", arguments: { q: "?" } },
    ]);
    const out = toOrchestrationChatMessage(msg) as any;
    assert.equal(out.content?.[0]?.type, "text");
    assert.equal(out.content?.[0]?.text, "here you go:");
    assert.equal(out.reasoning_content?.[0]?.content, "hmm");
    assert.equal(out.tool_calls?.[0]?.function?.name, "search");
  });
});

// ---------- tool results -------------------------------------------------

describe("toOrchestrationChatMessage — tool result", () => {
  it("preserves tool_call_id", () => {
    const msg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "get_weather",
      content: [{ type: "text", text: "sunny, 22°C" }],
      isError: false,
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg) as any;
    assert.equal(out.role, "tool");
    assert.equal(out.tool_call_id, "call_1");
    assert.equal(out.content, "sunny, 22°C");
  });

  it("prepends [tool-error] on isError", () => {
    const msg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "search",
      content: [{ type: "text", text: "no results" }],
      isError: true,
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg) as any;
    assert.match(out.content, /^\[tool-error\]/);
  });

  it("renders image blocks as [image: <mime>] placeholders", () => {
    const msg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "screenshot",
      content: [
        { type: "text", text: "here" },
        { type: "image", data: "AAA", mimeType: "image/png" },
      ],
      isError: false,
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg) as any;
    assert.match(out.content, /here\n\[image: image\/png\]/);
  });
});

// ---------- developer messages (omp fork) --------------------------------

describe("toOrchestrationChatMessage — developer (omp fork)", () => {
  it("maps a string-content developer message to a system message", () => {
    const msg = { role: "developer", content: "be terse", timestamp: now };
    const out = toOrchestrationChatMessage(msg as any) as any;
    assert.equal(out.role, "system");
    assert.equal(out.content, "be terse");
  });

  it("flattens array-content developer messages to text", () => {
    const msg = {
      role: "developer",
      content: [
        { type: "text", text: "line one" },
        { type: "text", text: "line two" },
      ],
      timestamp: now,
    };
    const out = toOrchestrationChatMessage(msg as any) as any;
    assert.equal(out.role, "system");
    assert.equal(out.content, "line one\nline two");
  });

  it("never produces a tool message without a tool_call_id", () => {
    // Regression: previously a developer message fell through to the tool
    // converter, yielding { role: 'tool', tool_call_id: undefined } → 400.
    const msg = { role: "developer", content: "x", timestamp: now };
    const out = toOrchestrationChatMessage(msg as any) as any;
    assert.notEqual(out.role, "tool");
    assert.equal(out.tool_call_id, undefined);
  });

  it("normalizes a stray system-role message to a system wire message", () => {
    // Neither fork declares a `system` role in the Message union, but if one
    // leaks into context.messages it must not become a tool_call_id-less tool.
    const msg = { role: "system", content: "stay defensive", timestamp: now };
    const out = toOrchestrationChatMessage(msg as any) as any;
    assert.equal(out.role, "system");
    assert.equal(out.content, "stay defensive");
    assert.notEqual(out.role, "tool");
  });
});

// ---------- tool result images --------------------------------------------

describe("splitHistory — images in tool results", () => {
  const image = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
  const result = (toolCallId: string, content: ToolResultMessage["content"]): ToolResultMessage => ({
    role: "toolResult",
    toolCallId,
    toolName: "see",
    content,
    isError: false,
    timestamp: now,
  });
  const context: Context = {
    messages: [
      { role: "user", content: "look at both", timestamp: now },
      {
        role: "assistant",
        content: ["c1", "c2"].map((id) => ({ type: "toolCall" as const, id, name: "see", arguments: {} })),
        api: "sap-aicore",
        provider: "sap-aicore",
        model: "vision",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: now,
      },
      result("c1", [{ type: "text", text: "first" }, image("AAA")]),
      result("c2", [image("BBB")]),
    ],
  };
  const model = { provider: "sap-aicore", api: "sap-aicore", id: "vision" };
  const sent = (input: string[]) => {
    const { messagesHistory, messages } = splitHistory(context, { ...model, input });
    return [...messagesHistory, ...messages];
  };

  it("follow all results of the turn in one user message", () => {
    const out = sent(["text", "image"]);
    assert.deepEqual(out.map(({ role }) => role), ["user", "assistant", "tool", "tool", "user"]);
    assert.deepEqual(out.at(-1)!.content, [
      { type: "text", text: "Attached image(s) from tool result:" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "image_url", image_url: { url: "data:image/png;base64,BBB" } },
    ]);
  });

  it("stay placeholders for a model without vision", () => {
    const out = sent(["text"]);
    assert.deepEqual(out.map(({ role }) => role), ["user", "assistant", "tool", "tool"]);
    assert.equal(out.at(-1)!.content, "[image: image/png]");
  });
});

// ---------- splitHistory -------------------------------------------------

describe("splitHistory", () => {
  it("puts the trailing user message into messages, prior into history", () => {
    const ctx: Context = {
      messages: [
        { role: "user", content: "old q", timestamp: now },
        assistantWith([{ type: "text", text: "old a" }]),
        { role: "user", content: "new q", timestamp: now },
      ],
    };
    const { messagesHistory, messages } = splitHistory(ctx);
    assert.equal(messages.length, 1);
    assert.equal((messages[0] as any).content, "new q");
    assert.equal(messagesHistory.length, 2);
    assert.equal((messagesHistory[0] as any).content, "old q");
    assert.equal((messagesHistory[1] as any).content, "old a");
  });

  it("replays current prompt and tools from transcript system messages", () => {
    const read = {
      name: "read",
      description: "Read a file",
      parameters: { type: "object" },
    } as any;
    const old = {
      name: "old",
      description: "Old tool",
      parameters: { type: "object" },
    } as any;
    const bash = {
      name: "bash",
      description: "Run a command",
      parameters: { type: "object" },
    } as any;
    const ctx = normalizeContext({
      systemPrompt: "base",
      tools: [read, old],
      messages: [],
    });
    ctx.messages.push(
      {
        role: "system",
        content: "later",
        sections: { removed: "old", rules: "rules" },
        toolsRemoved: [{ name: "old" }],
        toolsAdded: [bash],
        timestamp: now,
      },
      {
        role: "system",
        content: "",
        sections: { removed: null, rules: "updated" },
        timestamp: now + 1,
      },
      { role: "user", content: "hi", timestamp: now + 2 },
    );

    const { messagesHistory, messages } = splitHistory(ctx);

    assert.deepEqual(resolveContextTools(ctx)?.map((tool) => tool.name), [
      "read",
      "bash",
    ]);
    assert.equal(messagesHistory.length, 1);
    assert.equal((messagesHistory[0] as any).role, "system");
    assert.equal((messagesHistory[0] as any).content, "base\n\nlater\n\nupdated");
    assert.equal(messages.length, 1);
  });

  it("keeps the leading system message frozen and emits mid-conversation system deltas inline", () => {
    const turn1 = normalizeContext({
      systemPrompt: "base prompt",
      messages: [
        { role: "user", content: "start", timestamp: now },
        assistantWith([{ type: "toolCall", id: "c1", name: "review", arguments: {} }]),
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "review",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: now + 1,
        },
      ],
    });
    const before = splitHistory(turn1);

    const turn2 = {
      messages: [
        ...turn1.messages,
        {
          role: "system" as const,
          content: "",
          sections: { findings: "Fix #1 done", oldSection: null },
          timestamp: now + 2,
        },
      ],
    };
    const afterDelta = splitHistory(turn2);

    // Message #0 must remain byte-for-byte identical to turn 1 so prefix prompt caches hold.
    assert.deepEqual(afterDelta.messagesHistory[0], before.messagesHistory[0]);
    assert.equal((afterDelta.messagesHistory[0] as any).content, "base prompt");
    const wire2 = [...afterDelta.messagesHistory, ...afterDelta.messages];
    assert.deepEqual(wire2.map((m) => m.role), ["system", "user", "assistant", "tool", "user"]);
    assert.match(String(wire2.at(-1)!.content), /<system-update>/);
    assert.match(String(wire2.at(-1)!.content), /Updated system prompt section "findings":\n\nFix #1 done/);
    assert.match(String(wire2.at(-1)!.content), /Removed system prompt section "oldSection"\./);

    // Turn 3 preserves turn 2's full prefix byte-for-byte.
    const turn3 = {
      messages: [
        ...turn2.messages,
        assistantWith([{ type: "text", text: "continuing" }]),
        { role: "user" as const, content: "next", timestamp: now + 3 },
      ],
    };
    const afterNext = splitHistory(turn3);
    const wire3 = [...afterNext.messagesHistory, ...afterNext.messages];
    assert.deepEqual(wire3.slice(0, wire2.length), wire2);
  });

  it("merges mid-conversation system deltas into an adjacent user message without creating consecutive user turns", () => {
    const ctx = normalizeContext({
      systemPrompt: "base",
      messages: [
        { role: "user", content: "q1", timestamp: now },
        assistantWith([{ type: "text", text: "a1" }]),
        { role: "user", content: "q2", timestamp: now + 1 },
      ],
    });
    ctx.messages.push(
      { role: "system", content: "", sections: { memory: "new fact" }, timestamp: now + 2 },
      assistantWith([{ type: "text", text: "a2" }]),
      { role: "system", content: "", sections: { plan: "step 2" }, timestamp: now + 3 },
      { role: "user", content: "q3", timestamp: now + 4 },
    );

    const { messagesHistory, messages } = splitHistory(ctx);
    const wire = [...messagesHistory, ...messages];
    assert.deepEqual(wire.map((m) => m.role), ["system", "user", "assistant", "user", "assistant", "user"]);
    assert.equal(wire[0]!.content, "base");
    assert.match(String(wire[3]!.content), /^q2\n\n<system-update>[\s\S]*new fact[\s\S]*<\/system-update>$/);
    assert.match(String(wire[5]!.content), /^<system-update>[\s\S]*step 2[\s\S]*<\/system-update>\n\nq3$/);
  });

  it("skips tool-only mid-conversation system deltas that carry no text or section updates", () => {
    const ctx = normalizeContext({
      systemPrompt: "base",
      messages: [
        { role: "user", content: "q1", timestamp: now },
        assistantWith([{ type: "text", text: "a1" }]),
      ],
    });
    ctx.messages.push(
      {
        role: "system",
        content: "",
        toolsAdded: [{ name: "extra", description: "extra", parameters: { type: "object" } } as any],
        timestamp: now + 1,
      },
      { role: "user", content: "q2", timestamp: now + 2 },
    );
    const { messagesHistory, messages } = splitHistory(ctx);
    const wire = [...messagesHistory, ...messages];
    assert.deepEqual(wire.map((m) => m.role), ["system", "user", "assistant", "user"]);
    assert.equal(wire[3]!.content, "q2");
  });

  it("joins a string[] systemPrompt (omp fork) into one system message", () => {
    const ctx = {
      systemPrompt: ["first block", "second block"],
      messages: [{ role: "user", content: "hi", timestamp: now }],
    } as unknown as Context;
    const { messagesHistory } = splitHistory(ctx);
    assert.equal((messagesHistory[0] as any).role, "system");
    assert.equal((messagesHistory[0] as any).content, "first block\n\nsecond block");
  });

  it("skips an empty string[] systemPrompt", () => {
    const ctx = {
      systemPrompt: [],
      messages: [{ role: "user", content: "hi", timestamp: now }],
    } as unknown as Context;
    const { messagesHistory } = splitHistory(ctx);
    assert.equal(messagesHistory.length, 0);
  });

  it("keeps a developer message in history as a system message", () => {
    const ctx = {
      messages: [
        { role: "developer", content: "you are terse", timestamp: now },
        { role: "user", content: "hi", timestamp: now },
      ],
    } as unknown as Context;
    const { messagesHistory, messages } = splitHistory(ctx);
    assert.equal(messagesHistory.length, 1);
    assert.equal((messagesHistory[0] as any).role, "system");
    assert.equal((messagesHistory[0] as any).content, "you are terse");
    assert.equal(messages.length, 1);
    assert.equal((messages[0] as any).content, "hi");
  });

  // --- interaction: context.systemPrompt + inlined developer/system msgs ---
  // These pin the exact placement/ordering the orchestration endpoint
  // receives. Multiple system messages are valid; ordering is preserved.

  it("systemPrompt leads, then an earlier developer message, both in history", () => {
    const ctx = {
      systemPrompt: "global rules",
      messages: [
        { role: "developer", content: "extra dev note", timestamp: now },
        { role: "user", content: "hi", timestamp: now },
      ],
    } as unknown as Context;
    const { messagesHistory, messages } = splitHistory(ctx);
    // systemPrompt is injected first, developer-as-system follows in order.
    assert.equal(messagesHistory.length, 2);
    assert.equal((messagesHistory[0] as any).role, "system");
    assert.equal((messagesHistory[0] as any).content, "global rules");
    assert.equal((messagesHistory[1] as any).role, "system");
    assert.equal((messagesHistory[1] as any).content, "extra dev note");
    assert.equal(messages.length, 1);
    assert.equal((messages[0] as any).content, "hi");
  });

  it("a developer message after the trailing user lands in messages (template)", () => {
    const ctx = {
      systemPrompt: "global rules",
      messages: [
        { role: "user", content: "hi", timestamp: now },
        { role: "developer", content: "late steer", timestamp: now },
      ],
    } as unknown as Context;
    const { messagesHistory, messages } = splitHistory(ctx);
    // Only the systemPrompt sits in history; the post-user developer message
    // is carried in `messages` (merged into prompt.template) in order.
    assert.equal(messagesHistory.length, 1);
    assert.equal((messagesHistory[0] as any).content, "global rules");
    assert.equal(messages.length, 2);
    assert.equal((messages[0] as any).content, "hi");
    assert.equal((messages[1] as any).role, "system");
    assert.equal((messages[1] as any).content, "late steer");
  });

  it("array systemPrompt + developer message: order is systemPrompt then developer", () => {
    const ctx = {
      systemPrompt: ["block A", "block B"],
      messages: [
        { role: "developer", content: "dev", timestamp: now },
        { role: "user", content: "hi", timestamp: now },
      ],
    } as unknown as Context;
    const { messagesHistory } = splitHistory(ctx);
    assert.equal(messagesHistory.length, 2);
    assert.equal((messagesHistory[0] as any).content, "block A\n\nblock B");
    assert.equal((messagesHistory[1] as any).content, "dev");
  });

  it("empty context → both arrays empty", () => {
    const ctx: Context = { messages: [] };
    const { messagesHistory, messages } = splitHistory(ctx);
    assert.equal(messagesHistory.length, 0);
    assert.equal(messages.length, 0);
  });

  it("drops a trailing empty assistant shell (omp continuation prefill)", () => {
    // Regression: omp can append an empty assistant message after the user
    // turn. The orchestration LLM module rejects assistant messages with
    // neither text nor tool_calls (400).
    const ctx: Context = {
      messages: [
        { role: "user", content: "hey", timestamp: now },
        assistantWith([]),
      ],
    };
    const { messagesHistory, messages } = splitHistory(ctx);
    assert.equal(messagesHistory.length, 0);
    assert.equal(messages.length, 1);
    assert.equal((messages[0] as any).role, "user");
    assert.equal((messages[0] as any).content, "hey");
  });

  it("drops an empty assistant turn from history but keeps real turns", () => {
    const ctx: Context = {
      messages: [
        { role: "user", content: "q1", timestamp: now },
        assistantWith([]), // empty shell (e.g. aborted / unhandled blocks)
        { role: "user", content: "q2", timestamp: now },
      ],
    };
    const { messagesHistory, messages } = splitHistory(ctx);
    // Only the first real user turn survives in history; empty assistant gone.
    assert.equal(messagesHistory.length, 1);
    assert.equal((messagesHistory[0] as any).content, "q1");
    assert.equal(messages.length, 1);
    assert.equal((messages[0] as any).content, "q2");
  });

  it("converts foreign reasoning to text instead of replaying its signature", () => {
    const foreign = {
      ...assistantWith([
        { type: "thinking", thinking: "foreign thought", thinkingSignature: "opaque-signature" },
        { type: "text", text: "answer" },
      ]),
      api: "openai-responses",
      provider: "github-copilot",
      model: "gpt-5.5",
    } as AssistantMessage;
    const ctx: Context = {
      messages: [
        { role: "user", content: "old q", timestamp: now },
        foreign,
        { role: "user", content: "new q", timestamp: now },
      ],
    };

    const { messagesHistory } = (splitHistory as any)(ctx, {
      api: "sap-ai-core",
      provider: "sap-ai-core",
      id: "gpt-5.5",
    });
    const assistant = messagesHistory[1] as any;

    assert.equal(assistant.reasoning_content, undefined);
    assert.deepEqual(
      assistant.content.map((item: any) => item.text),
      ["foreign thought", "answer"],
    );
  });

  it("preserves same-model reasoning signatures", () => {
    const assistantMessage = assistantWith([
      { type: "thinking", thinking: "same thought", thinkingSignature: "same-signature" },
      { type: "text", text: "answer" },
    ]);
    const ctx: Context = {
      messages: [
        { role: "user", content: "old q", timestamp: now },
        assistantMessage,
        { role: "user", content: "new q", timestamp: now },
      ],
    };

    const { messagesHistory } = splitHistory(ctx, {
      api: assistantMessage.api,
      provider: assistantMessage.provider,
      id: assistantMessage.model,
    });
    assert.equal((messagesHistory[1] as any).reasoning_content[0].signature, "same-signature");
  });

  it("normalizes oversized tool-call IDs and preserves assistant/result pairing", () => {
    const longId = `call_${"a".repeat(24)}|${"opaque+/=".repeat(60)}`;
    const ctx: Context = {
      messages: [
        { role: "user", content: "call it", timestamp: now },
        assistantWith([{ type: "toolCall", id: longId, name: "t", arguments: {} }]),
        {
          role: "toolResult",
          toolCallId: longId,
          toolName: "t",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: now,
        },
        { role: "user", content: "thanks", timestamp: now },
      ],
    };

    const { messagesHistory } = splitHistory(ctx);
    const assistantId = (messagesHistory[1] as any).tool_calls[0].id as string;
    const resultId = (messagesHistory[2] as any).tool_call_id as string;

    assert.ok(assistantId.length <= 64, `expected ID <= 64 chars, got ${assistantId.length}`);
    assert.match(assistantId, /^[a-zA-Z0-9_-]+$/);
    assert.equal(resultId, assistantId);
  });

  it("keeps an assistant turn that has tool_calls but no text", () => {
    const ctx: Context = {
      messages: [
        { role: "user", content: "call it", timestamp: now },
        assistantWith([{ type: "toolCall", id: "c1", name: "t", arguments: {} }]),
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "t",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: now,
        },
        { role: "user", content: "thanks", timestamp: now },
      ],
    };
    const { messagesHistory } = splitHistory(ctx);
    // user + assistant(tool_calls) + tool result all retained.
    assert.equal(messagesHistory.length, 3);
    assert.ok((messagesHistory[1] as any).tool_calls?.length === 1);
  });

  it("keeps trailing tool-result messages in messages, not history", () => {
    const ctx: Context = {
      messages: [
        { role: "user", content: "call the tool", timestamp: now },
        assistantWith([{ type: "toolCall", id: "c1", name: "t", arguments: {} }]),
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "t",
          content: [{ type: "text", text: "result" }],
          isError: false,
          timestamp: now,
        },
        { role: "user", content: "and now summarize", timestamp: now },
      ],
    };
    const { messagesHistory, messages } = splitHistory(ctx);
    // History: previous user + assistant tool-call + tool result
    assert.equal(messagesHistory.length, 3);
    // Trailing user
    assert.equal(messages.length, 1);
    assert.equal((messages[0] as any).content, "and now summarize");
  });
});
