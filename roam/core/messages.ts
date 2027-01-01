// Convert Pi transcript messages ↔ SAP AI Core orchestration ChatMessages.
//
// The orchestration v2 API splits input into two arrays:
//   - `messagesHistory`: prior turns (assistant + user + tool)
//   - `messages`: new messages for this call (usually the trailing user turn
//     plus any placeholder-driven template messages from the config)
//
// splitHistory() puts the last user message into `messages` and the rest into
// `messagesHistory`. The current transcript system prompt is inserted as a
// leading system message in messagesHistory.

import { createHash } from "node:crypto";
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  renderSystemMessageUpdate,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type Message,
  type SystemMessage,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type UserMessage,
} from "@earendil-works/pi-ai";

const SIG_MARKER = "__sig_";
// Gemini rejects a step whose first tool call has no signature, such as one another model made. Google documents this
// value for them: https://ai.google.dev/gemini-api/docs/thought-signatures
const SKIP_SIGNATURE = "skip_thought_signature_validator";

// AI Core accepts only [A-Za-z0-9_-] tool IDs up to 64 characters.
export function normalizeToolCallId(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (safe.length <= 64) return safe;

  const hash = createHash("sha256").update(id).digest("hex").slice(0, 16);
  return `${safe.slice(0, 64 - hash.length - 1)}_${hash}`;
}

/**
 * SAP AI Core orchestration embeds Gemini's encrypted thought signature in
 * tool-call IDs (`<id>__sig_<signature>`). Split it into Pi's `id` and
 * `thoughtSignature` so `id` stays short while preserving lossless replay.
 */
export function splitSignedToolCallId(wireId: string): { id: string; thoughtSignature?: string } {
  const idx = wireId.indexOf(SIG_MARKER);
  if (idx <= 0) return { id: wireId };
  const thoughtSignature = wireId.slice(idx + SIG_MARKER.length);
  if (thoughtSignature.length === 0) return { id: wireId };
  return { id: wireId.slice(0, idx), thoughtSignature };
}

function toWireToolCallId(tc: ToolCall, sameModel: boolean): string {
  if (sameModel) {
    if (tc.id.includes(SIG_MARKER)) return tc.id;
    if (tc.thoughtSignature) return `${tc.id}${SIG_MARKER}${tc.thoughtSignature}`;
  }
  return normalizeToolCallId(tc.id.split(SIG_MARKER, 1)[0]!);
}

/**
 * Local aliases for the wire-format message shapes accepted by the
 * orchestration completion endpoint. Kept structural (no imports from
 * `@sap-ai-sdk`) so we stay dependency-free.
 */
export type UserChatMessageContentItem =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "low" | "high" | "auto" } };
export interface SystemChatMessage {
  role: "system";
  content: string;
}
export interface UserChatMessage {
  role: "user";
  content: string | UserChatMessageContentItem[];
}
export interface AssistantChatMessage {
  role: "assistant";
  content?: string | Array<{ type: "text"; text: string }> | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  reasoning_content?: Array<{ content: string; signature?: string }>;
}
export interface ToolChatMessage {
  role: "tool";
  tool_call_id: string;
  content: string;
}
export type ChatMessage =
  | SystemChatMessage
  | UserChatMessage
  | AssistantChatMessage
  | ToolChatMessage;

/**
 * Replace unpaired UTF-16 surrogate halves with U+FFFD so JSON.stringify never
 * emits an invalid Unicode sequence over the wire.
 *
 * SAP AI Core's orchestration endpoint has historically rejected requests
 * containing lone surrogates (they fail the "Well-formed UTF-8" check).
 */
export function sanitizeSurrogates(input: string): string {
  if (typeof input !== "string") {
    // Defensive: omp's pi-ai fork sometimes hands us non-string content
    // (e.g. an array of content blocks that was already coerced upstream).
    // Stringify rather than crash — the caller is responsible for shape.
    return String(input ?? "");
  }
  return input.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

type CompatibleContext = Context | TranscriptContext;

function asTranscriptContext(context: CompatibleContext): TranscriptContext {
  if (!("systemPrompt" in context) && !("tools" in context)) {
    return context as TranscriptContext;
  }
  const legacy = context as Context & { systemPrompt?: string | string[] };
  return normalizeContext({
    ...legacy,
    systemPrompt: Array.isArray(legacy.systemPrompt)
      ? legacy.systemPrompt.join("\n\n")
      : legacy.systemPrompt,
  });
}

export function resolveContextTools(
  context: CompatibleContext,
): Tool<any>[] | undefined {
  const tools = getCurrentTools(asTranscriptContext(context).messages);
  return tools.length > 0 ? tools : undefined;
}

export function resolveSystemPrompt(context: CompatibleContext): string {
  return sanitizeSurrogates(
    getCurrentSystemPrompt(asTranscriptContext(context).messages),
  );
}

/**
 * Split a transcript into its contiguous leading system messages (folded into
 * one frozen initial system prompt so prompt-cache prefixes stay stable) and
 * the remaining conversation messages (which may still contain mid-conversation
 * positional system deltas to emit inline).
 */
export function splitLeadingSystem(context: CompatibleContext): {
  leadingSystem: string;
  rest: TranscriptContext["messages"];
} {
  const messages = asTranscriptContext(context).messages;
  let firstNonSystem = 0;
  while (
    firstNonSystem < messages.length &&
    (messages[firstNonSystem] as { role: string }).role === "system"
  ) {
    firstNonSystem++;
  }
  const leadingSystem =
    firstNonSystem > 0
      ? sanitizeSurrogates(getCurrentSystemPrompt(messages.slice(0, firstNonSystem)))
      : "";
  return { leadingSystem, rest: messages.slice(firstNonSystem) };
}

function formatSystemUpdate(updates: readonly string[]): string {
  return `<system-update>\n${updates.join("\n\n")}\n</system-update>`;
}

function appendTextToUser(message: UserChatMessage, text: string): void {
  if (typeof message.content === "string") {
    message.content = `${message.content}\n\n${text}`;
  } else {
    message.content = [...message.content, { type: "text", text }];
  }
}

function prependTextToUser(message: UserChatMessage, text: string): void {
  if (typeof message.content === "string") {
    message.content = `${text}\n\n${message.content}`;
  } else {
    message.content = [{ type: "text", text }, ...message.content];
  }
}

// ---------- user message ---------------------------------------------------

function encodeImageAsDataUrl(img: ImageContent): string {
  // pi stores image data as base64 (per docs). Emit a data URL for SDK.
  return `data:${img.mimeType};base64,${img.data}`;
}

function toUserChatMessage(msg: UserMessage): UserChatMessage {
  if (typeof msg.content === "string") {
    return { role: "user", content: sanitizeSurrogates(msg.content) };
  }
  const items: UserChatMessageContentItem[] = [];
  for (const block of msg.content) {
    if (block.type === "text") {
      const text = sanitizeSurrogates(block.text);
      if (text.trim().length > 0) items.push({ type: "text", text });
    } else if (block.type === "image") {
      items.push({
        type: "image_url",
        image_url: { url: encodeImageAsDataUrl(block) },
      });
    }
  }
  return { role: "user", content: items.length > 0 ? items : " " };
}

// ---------- assistant message ---------------------------------------------

type TargetModel = { provider: string; api: string; id: string; input?: readonly string[] };

function toAssistantChatMessage(msg: AssistantMessage, targetModel?: TargetModel): AssistantChatMessage {
  const textBlocks: TextContent[] = [];
  const thinkingBlocks: ThinkingContent[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of msg.content) {
    if (block.type === "text") textBlocks.push(block);
    else if (block.type === "thinking") thinkingBlocks.push(block);
    else if (block.type === "toolCall") toolCalls.push(block);
  }

  const nonEmptyText = textBlocks.filter(
    (block) => sanitizeSurrogates(block.text).trim().length > 0,
  );

  const sameModel =
    targetModel === undefined ||
    (msg.provider === targetModel.provider && msg.api === targetModel.api && msg.model === targetModel.id);
  const replayThinking = sameModel ? thinkingBlocks : [];
  const contentBlocks = sameModel
    ? nonEmptyText
    : [
        ...thinkingBlocks
          .filter((block) => block.thinking.trim().length > 0)
          .map<TextContent>((block) => ({ type: "text", text: block.thinking })),
        ...nonEmptyText,
      ];

  const out: AssistantChatMessage = { role: "assistant" };
  if (contentBlocks.length > 0) {
    if (contentBlocks.length === 1 && replayThinking.length === 0 && toolCalls.length === 0) {
      out.content = sanitizeSurrogates(contentBlocks[0]!.text);
    } else {
      out.content = contentBlocks.map((block) => ({
        type: "text" as const,
        text: sanitizeSurrogates(block.text),
      }));
    }
  }
  if (replayThinking.length > 0) {
    out.reasoning_content = replayThinking.map((block) => ({
      content: sanitizeSurrogates(block.thinking),
      signature: block.thinkingSignature,
    }));
  }
  if (toolCalls.length > 0) {
    const wireIds = toolCalls.map((tc) => toWireToolCallId(tc, sameModel));
    if (targetModel && /gemini/i.test(targetModel.id) && !wireIds[0]!.includes(SIG_MARKER)) {
      wireIds[0] += `${SIG_MARKER}${SKIP_SIGNATURE}`;
    }
    out.tool_calls = toolCalls.map((tc, index) => ({
      id: wireIds[index]!,
      type: "function" as const,
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments ?? {}),
      },
    }));
  }
  return out;
}

/**
 * True when an assistant chat message would serialize to neither text nor
 * tool_calls. The orchestration LLM module rejects such messages with
 * "Assistant message has neither text nor tool_calls" (400). This happens
 * when:
 *   - omp appends a trailing empty assistant shell as a continuation
 *     prefill (the template API has no notion of assistant prefill), or
 *   - a history turn's only content is a block type we don't serialize
 *     (redactedThinking / fallback / image / server-tool), or
 *   - a reasoning-only turn carries reasoning_content but no text/tools
 *     (reasoning_content alone does not satisfy the API's requirement).
 * reasoning_content does NOT rescue an otherwise-empty message.
 */
function isOrchestrationEmptyAssistant(m: ChatMessage): boolean {
  if (m.role !== "assistant") return false;
  const a = m as AssistantChatMessage;
  if (Array.isArray(a.tool_calls) && a.tool_calls.length > 0) return false;
  const c = a.content;
  if (typeof c === "string") return c.trim().length === 0;
  if (Array.isArray(c)) return c.every((item) => item.text.trim().length === 0);
  return true; // undefined / null
}

// ---------- developer message ---------------------------------------------

/**
 * omp's pi-ai fork carries a first-class `developer` role (OpenAI-style,
 * the successor to `system`). The earendil fork that the pi entry point
 * uses has no such role. The orchestration template only understands
 * system/user/assistant/tool, so we fold developer messages into a
 * `system` wire message. Without this, the generic converter below would
 * treat a developer message as a tool result and emit a `tool_call_id`-less
 * tool message, which the completion endpoint rejects with a 400.
 */
function toDeveloperChatMessage(msg: {
  content: string | Array<{ type: string; text?: string; mimeType?: string }>;
}): SystemChatMessage {
  return { role: "system", content: flattenToText(msg.content) };
}

/** Flatten string|block-array content down to a sanitized plain string. */
function flattenToText(
  content: string | Array<{ type: string; text?: string; mimeType?: string }>,
): string {
  if (typeof content === "string") return sanitizeSurrogates(content);
  if (!Array.isArray(content)) return sanitizeSurrogates(String(content ?? ""));
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(sanitizeSurrogates(block.text));
    } else if (block.type === "image") {
      parts.push(`[image: ${block.mimeType ?? "unknown"}]`);
    }
  }
  return parts.join("\n");
}

// ---------- tool result ---------------------------------------------------

/**
 * Tool results become ToolChatMessages. Orchestration v2's ToolChatMessage
 * carries `content: string | TextContent[]`, so an image leaves an
 * `[image: <mime>]` placeholder here and travels in a user message after the
 * results (see toolImagesAfter).
 */
function toToolChatMessage(msg: ToolResultMessage): ToolChatMessage {
  const parts: string[] = [];
  for (const block of msg.content) {
    if (block.type === "text") parts.push(sanitizeSurrogates(block.text));
    else if (block.type === "image") parts.push(`[image: ${block.mimeType}]`);
  }
  const combined = parts.join("\n") || "";
  return {
    role: "tool",
    tool_call_id: normalizeToolCallId(msg.toolCallId),
    content: msg.isError ? `[tool-error] ${combined}` : combined,
  };
}

/**
 * The images of the tool results that end at `index`, as one user message.
 * It must come after all results of a turn: providers reject a tool call
 * whose result doesn't follow directly.
 */
function toolImagesAfter(
  messages: readonly Message[],
  index: number,
  targetModel?: TargetModel,
): UserChatMessage[] {
  if (messages[index]?.role !== "toolResult") return [];
  if (!targetModel?.input?.includes("image") || messages[index + 1]?.role === "toolResult") return [];
  let firstResult = index;
  while (messages[firstResult - 1]?.role === "toolResult") firstResult--;
  const images = messages
    .slice(firstResult, index + 1)
    .flatMap((message) => (message as ToolResultMessage).content)
    .filter((block) => block.type === "image");
  if (images.length === 0) return [];
  return [{
    role: "user",
    content: [
      { type: "text", text: "Attached image(s) from tool result:" },
      ...images.map((image) => ({
        type: "image_url" as const,
        image_url: { url: encodeImageAsDataUrl(image) },
      })),
    ],
  }];
}

// ---------- top-level -----------------------------------------------------

/** Convert a single pi Message to an orchestration ChatMessage. */
export function toOrchestrationChatMessage(msg: Message, targetModel?: TargetModel): ChatMessage {
  // `role` is read structurally: omp's Message union includes a `developer`
  // role the earendil types don't declare, so we widen before switching.
  const role = (msg as { role: string }).role;
  if (role === "user") return toUserChatMessage(msg as UserMessage);
  if (role === "assistant") return toAssistantChatMessage(msg as AssistantMessage, targetModel);
  if (role === "developer") {
    return toDeveloperChatMessage(msg as unknown as { content: string });
  }
  // OMP does not declare a `system` role in its Message union. If one arrives,
  // normalize it to a system wire message rather
  // than letting it fall through to the tool converter (tool_call_id-less
  // tool messages are rejected with a 400 — the same bug the developer
  // branch above guards against).
  if (role === "system") {
    return toDeveloperChatMessage(msg as unknown as { content: string });
  }
  return toToolChatMessage(msg as ToolResultMessage);
}

// A stopped or failed reply may hold a tool call without a result, which Claude rejects on every later turn.
function isUnfinishedReply(message: Message): boolean {
  return message.role === "assistant" && (message.stopReason === "aborted" || message.stopReason === "error");
}

/**
 * Split a transcript into `messagesHistory` + trailing `messages`.
 *
 * Rules:
 *   - Contiguous leading system messages are folded into one leading system
 *     message in `messagesHistory` and stay frozen across later turns so
 *     prefix prompt caches (Claude/Gemini) are not invalidated.
 *   - Mid-conversation positional system deltas are rendered inline as
 *     `<system-update>` user text (merged with an immediately adjacent user
 *     message so we never introduce consecutive user turns).
 *   - The trailing user message goes into `messages`.
 *   - Everything before the trailing user message goes into `messagesHistory`.
 *   - If there is no user message at all, `messages` is empty (edge case;
 *     callers should not send this to the API).
 */
export function splitHistory(context: CompatibleContext, targetModel?: TargetModel): {
  messagesHistory: ChatMessage[];
  messages: ChatMessage[];
} {
  const { leadingSystem, rest } = splitLeadingSystem(context);
  const active = rest.filter((message) => !isUnfinishedReply(message as Message));
  const toolCallIds = new Map<string, string>();
  const converted: ChatMessage[] = [];
  let pendingUpdates: string[] = [];

  const flushPendingUpdates = (): void => {
    if (pendingUpdates.length === 0) return;
    const block = formatSystemUpdate(pendingUpdates);
    pendingUpdates = [];
    const previous = converted.at(-1);
    if (previous?.role === "user") {
      appendTextToUser(previous, block);
    } else {
      converted.push({ role: "user", content: block });
    }
  };

  for (let index = 0; index < active.length; index++) {
    const message = active[index]!;
    const role = (message as { role: string }).role;
    if (role === "system") {
      const update = sanitizeSurrogates(renderSystemMessageUpdate(message as SystemMessage));
      if (update.length > 0) pendingUpdates.push(update);
      continue;
    }

    if (role === "user") {
      const userMsg = toUserChatMessage(message as UserMessage);
      if (pendingUpdates.length > 0) {
        prependTextToUser(userMsg, formatSystemUpdate(pendingUpdates));
        pendingUpdates = [];
      }
      converted.push(userMsg);
      continue;
    }

    flushPendingUpdates();
    const out = toOrchestrationChatMessage(message as Message, targetModel);
    if (message.role === "assistant" && out.role === "assistant") {
      const calls = message.content.filter((block) => block.type === "toolCall");
      for (const [callIdx, call] of calls.entries()) {
        toolCallIds.set(call.id, out.tool_calls![callIdx]!.id);
      }
    } else if (out.role === "tool") {
      // Results must use the originating call's ID, including any foreign-signature removal.
      out.tool_call_id = toolCallIds.get((message as ToolResultMessage).toolCallId)
        ?? out.tool_call_id;
    }
    converted.push(out, ...toolImagesAfter(active as readonly Message[], index, targetModel));
  }
  flushPendingUpdates();

  // Find the last user message index.
  let trailingUserIdx = -1;
  for (let i = converted.length - 1; i >= 0; i--) {
    if (converted[i]!.role === "user") {
      trailingUserIdx = i;
      break;
    }
  }
  const messagesHistory: ChatMessage[] = [];
  if (leadingSystem.length > 0) {
    const sys: SystemChatMessage = { role: "system", content: leadingSystem };
    messagesHistory.push(sys);
  }
  if (trailingUserIdx < 0) {
    // No user message — treat everything as history.
    for (const m of converted) messagesHistory.push(m);
    return {
      messagesHistory: messagesHistory.filter((m) => !isOrchestrationEmptyAssistant(m)),
      messages: [],
    };
  }
  for (let i = 0; i < trailingUserIdx; i++) messagesHistory.push(converted[i]!);
  const messages = [converted[trailingUserIdx]!];
  // Include any trailing tool-result messages? No — those precede the user
  // message conventionally. If they show up after the user message
  // (unusual), they're still sent as `messages` for the API to process.
  for (let i = trailingUserIdx + 1; i < converted.length; i++) {
    messages.push(converted[i]!);
  }
  // Strip empty assistant shells (see isOrchestrationEmptyAssistant). Applied
  // to both arrays so a prefill or reasoning-only turn in either position
  // never triggers a 400. The trailing user message is unaffected.
  return {
    messagesHistory: messagesHistory.filter((m) => !isOrchestrationEmptyAssistant(m)),
    messages: messages.filter((m) => !isOrchestrationEmptyAssistant(m)),
  };
}
