// Wire-format helpers for the SAP AI Core foundation-models Responses API.
//
// The endpoint at
//   POST /v2/inference/deployments/{deploymentId}/v1/responses
// is the standard OpenAI Responses API, exposed verbatim by SAP for OpenAI
// foundation deployments. It is the only path that supports reasoning +
// function tools together for GPT-5.x (orchestration 400s — see
// docs/responses-api.md). This module is the pure translation between the
// pi-facing types and that wire format; no SDK imports.
//
// Request body shape (verified live):
//   { model, input:[…], tools:[{type:"function",name,parameters}],
//     reasoning:{effort,summary:"auto"}, include:["reasoning.encrypted_content"],
//     store:false, max_output_tokens, stream }
//
// Response `output[]` items (verified live):
//   reasoning            → { id, encrypted_content, summary:[{type:"summary_text",text}] }
//   function_call        → { id, call_id, name, arguments (JSON string), status }
//   message              → { role, content:[{type:"output_text",text}] }

import {
  renderSystemMessageUpdate,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type Model,
  type SystemMessage,
  type ThinkingLevel,
  type ToolCall,
  type ToolResultMessage,
  type UserMessage,
  type Tool,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { normalizeToolCallId, sanitizeSurrogates, splitLeadingSystem } from "./messages.ts";
import { REASONING_MAX_TOKENS_FLOOR, toReasoningEffort } from "./reasoning.ts";

// ---------- request-side types ------------------------------------------

/** Responses API tool — flattened (name/parameters at top level, unlike
 *  chat/completions' nested `function` object). */
export interface ResponsesTool {
  type: "function";
  name: string;
  description?: string;
  parameters?: unknown; // JSON schema
}

/** Effort levels the Responses API accepts. */
export type ResponsesEffort = "low" | "medium" | "high";

/** The JSON body POSTed to `/v1/responses`. `input` items are built by
 *  messages.ts (the reasoning-replay serializer). */
export interface ResponsesRequest {
  model: string;
  input: unknown[];
  tools?: ResponsesTool[];
  reasoning?: { effort: ResponsesEffort; summary: "auto" };
  include?: string[];
  store: boolean;
  max_output_tokens: number;
  stream?: boolean;
}

/** Translate pi Tool[] to the flattened Responses tool shape. */
export function toResponsesTools(
  tools: readonly Tool<any>[] | undefined,
): ResponsesTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map<ResponsesTool>((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    // pi's Tool.parameters is a typebox schema; typebox schemas ARE JSON Schema.
    parameters: (tool as any).parameters,
  }));
}

export interface BuildResponsesRequestParams {
  /** Wire model name (e.g. `gpt-5.5`). */
  model: string;
  /** Pre-serialized Responses input items (from messages.ts). */
  input: unknown[];
  tools?: ResponsesTool[];
  /** pi thinking level; mapped to reasoning.effort. */
  thinkingLevel?: ThinkingLevel;
  /** Caller's desired output-token budget. */
  maxOutputTokens: number;
  stream: boolean;
}

/**
 * Build the `/v1/responses` request body. Always stateless (`store:false`)
 * — pi drives the full history each turn and reasoning continuity rides on
 * echoed `encrypted_content` (see messages.ts), so no `previous_response_id`.
 *
 * When a thinking level is set, requests the visible reasoning summary
 * (`summary:"auto"`) and the opaque `encrypted_content` (via `include`) so it
 * can be replayed on the next turn. `max_output_tokens` is boosted to the
 * reasoning floor because on the Responses API it also covers reasoning
 * tokens. Never emits `max_tokens` (foundation OpenAI rejects it).
 */
export function buildResponsesRequest(p: BuildResponsesRequestParams): ResponsesRequest {
  const effort = toReasoningEffort(p.thinkingLevel);
  const req: ResponsesRequest = {
    model: p.model,
    input: p.input,
    store: false,
    max_output_tokens: effort
      ? Math.max(p.maxOutputTokens, REASONING_MAX_TOKENS_FLOOR)
      : p.maxOutputTokens,
  };
  if (p.tools && p.tools.length > 0) req.tools = p.tools;
  if (effort) {
    req.reasoning = { effort, summary: "auto" };
    req.include = ["reasoning.encrypted_content"];
  }
  if (p.stream) req.stream = true;
  return req;
}

// ---------- response-side types -----------------------------------------

export interface ResponsesOutputItem {
  type: string;
  id?: string;
  // reasoning
  encrypted_content?: string;
  summary?: Array<{ type?: string; text?: string }>;
  // function_call
  call_id?: string;
  name?: string;
  arguments?: string;
  status?: string;
  // message
  role?: string;
  content?: Array<{ type?: string; text?: string }>;
}

export interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
  [k: string]: unknown;
}

export interface ResponsesResponse {
  id?: string;
  object?: string;
  status?: string; // "completed" | "incomplete" | …
  model?: string;
  output?: ResponsesOutputItem[];
  usage?: ResponsesUsage;
  error?: { message?: string; code?: string | number; type?: string } | null;
  incomplete_details?: { reason?: string } | null;
  [k: string]: unknown;
}

// ---------- non-stream accessors ----------------------------------------

/** One preserved reasoning block: visible summary + opaque signature. */
export interface ReasoningBlock {
  id?: string;
  /** Concatenated summary_text parts (visible thinking). May be empty. */
  summaryText: string;
  /** Opaque `encrypted_content` to replay next turn as `thinkingSignature`. */
  encryptedContent?: string;
}

export function getReasoningBlocks(resp: ResponsesResponse): ReasoningBlock[] {
  const out: ReasoningBlock[] = [];
  for (const item of resp.output ?? []) {
    if (item.type !== "reasoning") continue;
    const summaryText = (item.summary ?? [])
      .map((s) => s.text ?? "")
      .filter((t) => t.length > 0)
      .join("\n");
    out.push({ id: item.id, summaryText, encryptedContent: item.encrypted_content });
  }
  return out;
}

export interface ResponsesFunctionCall {
  callId: string;
  name: string;
  arguments: string; // JSON string
}

export function getFunctionCalls(resp: ResponsesResponse): ResponsesFunctionCall[] {
  const out: ResponsesFunctionCall[] = [];
  for (const item of resp.output ?? []) {
    if (item.type !== "function_call") continue;
    if (!item.call_id || !item.name) continue;
    out.push({ callId: item.call_id, name: item.name, arguments: item.arguments ?? "{}" });
  }
  return out;
}

/** Concatenated assistant message text (output_text parts across message items). */
export function getMessageText(resp: ResponsesResponse): string {
  const parts: string[] = [];
  for (const item of resp.output ?? []) {
    if (item.type !== "message") continue;
    for (const c of item.content ?? []) {
      if ((c.type === "output_text" || c.type === "text") && c.text) parts.push(c.text);
    }
  }
  return parts.join("");
}

/** Normalized token usage aligned to pi's AssistantMessage.usage fields. */
export interface NormalizedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  reasoningTokens: number;
}

export function getResponsesUsage(resp: ResponsesResponse): NormalizedUsage | undefined {
  const u = resp.usage;
  if (!u) return undefined;
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = u.input_tokens_details?.cache_write_tokens ?? 0;
  const input = Math.max(0, (u.input_tokens ?? 0) - cached);
  const output = u.output_tokens ?? 0;
  return {
    input,
    output,
    cacheRead: cached,
    cacheWrite,
    totalTokens: u.total_tokens ?? input + output + cached + cacheWrite,
    reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

export function getResponsesId(resp: ResponsesResponse): string | undefined {
  return resp.id;
}

/**
 * Responses reports terminal state via `status` + `incomplete_details`, not a
 * per-choice finish_reason. Returns a hint the caller maps to pi StopReason:
 * "length" when truncated by max_output_tokens, else undefined.
 */
export function getIncompleteReason(resp: ResponsesResponse): string | undefined {
  if (resp.status === "incomplete") return resp.incomplete_details?.reason ?? "incomplete";
  return undefined;
}

/** HTTP-200 responses can still carry a non-null `error`. Surface it. */
export function extractResponsesError(resp: unknown): Error | undefined {
  if (!resp || typeof resp !== "object") return undefined;
  const err = (resp as ResponsesResponse).error;
  if (!err || typeof err !== "object") return undefined;
  const msg = err.message ?? "unknown error";
  const code = err.code !== undefined ? `${err.code}: ` : "";
  return new Error(`SAP AI Core Responses API error: ${code}${msg}`);
}

// ---------- responses URL -----------------------------------------------

/** Path (relative to `/v2/`) for the Responses API on a foundation deployment. */
export function responsesPath(deploymentId: string): string {
  return `inference/deployments/${encodeURIComponent(deploymentId)}/v1/responses`;
}

// ---------- request input serialization ---------------------------------
//
// pi Context.messages → Responses `input[]`. Ported from pi-ai's own
// convertResponsesMessages (its `./api/*` subpath is not importable inside
// pi's runtime, which aliases the whole package to a single compat file).
// Conventions preserved for correctness:
//   - same-model reasoning replays only when every accompanying text item keeps
//     its Responses ID; otherwise the reasoning chain is not safe to resume.
//     Foreign reasoning is converted to assistant text.
//   - tool-call ids are `call_id|fc_itemId`; call ids are normalized for AI Core,
//     and foreign Responses item ids are omitted rather than replayed.

function flattenText(content: unknown): string {
  if (typeof content === "string") return sanitizeSurrogates(content);
  if (!Array.isArray(content)) return sanitizeSurrogates(String(content ?? ""));
  const parts: string[] = [];
  for (const b of content as Array<{ type: string; text?: string; mimeType?: string }>) {
    if (b.type === "text" && typeof b.text === "string") parts.push(sanitizeSurrogates(b.text));
    else if (b.type === "image") parts.push(`[image: ${b.mimeType ?? "unknown"}]`);
  }
  return parts.join("\n");
}

function inputImage(image: ImageContent): unknown {
  return { type: "input_image", detail: "auto", image_url: `data:${image.mimeType};base64,${image.data}` };
}

function userInputItem(msg: UserMessage): unknown {
  if (typeof msg.content === "string") {
    return { role: "user", content: [{ type: "input_text", text: sanitizeSurrogates(msg.content) }] };
  }
  const content: unknown[] = [];
  for (const b of msg.content) {
    if (b.type === "text") content.push({ type: "input_text", text: sanitizeSurrogates(b.text) });
    else if (b.type === "image") {
      content.push(inputImage(b));
    }
  }
  return { role: "user", content };
}

type ResponsesTargetModel = Pick<Model<any>, "provider" | "api" | "id"> & Partial<Pick<Model<any>, "input">>;

function responsesMessageId(signature: string | undefined): string | undefined {
  if (!signature) return undefined;
  try {
    const parsed = JSON.parse(signature);
    return parsed?.v === 1 && typeof parsed.id === "string" && parsed.id.length <= 64
      ? parsed.id
      : undefined;
  } catch {
    return signature.length <= 64 ? signature : undefined;
  }
}

function pushAssistantItems(
  items: unknown[],
  msg: AssistantMessage,
  msgIndex: number,
  targetModel?: ResponsesTargetModel,
): void {
  const sameModel =
    targetModel === undefined ||
    (msg.provider === targetModel.provider && msg.api === targetModel.api && msg.model === targetModel.id);
  const textBlocks = msg.content.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text");
  const replayReasoning = sameModel && textBlocks.every((block) => responsesMessageId(block.textSignature) !== undefined);
  let textIdx = 0;
  const pushText = (text: string, responseId?: string): void => {
    const fallbackId = textIdx === 0 ? `msg_pi_${msgIndex}` : `msg_pi_${msgIndex}_${textIdx}`;
    textIdx++;
    items.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: sanitizeSurrogates(text), annotations: [] }],
      status: "completed",
      id: responseId ?? fallbackId,
    });
  };

  for (const block of msg.content) {
    if (block.type === "thinking") {
      if (!replayReasoning) {
        if (!sameModel && block.thinking.trim().length > 0) pushText(block.thinking);
        continue;
      }
      if (block.thinkingSignature) {
        try {
          items.push(JSON.parse(block.thinkingSignature));
        } catch {
          /* malformed signature — drop rather than send garbage */
        }
      }
    } else if (block.type === "text") {
      pushText(block.text, sameModel ? responsesMessageId(block.textSignature) : undefined);
    } else if (block.type === "toolCall") {
      const tc = block as ToolCall;
      const [rawCallId = tc.id, itemId] = tc.id.split("|");
      const item: Record<string, unknown> = {
        type: "function_call",
        call_id: responsesCallId(rawCallId),
        name: tc.name,
        arguments: JSON.stringify(tc.arguments ?? {}),
      };
      if (sameModel && itemId?.startsWith("fc_") && itemId.length <= 64) item.id = itemId;
      items.push(item);
    }
  }
}

// Gemini thought signatures embedded by orchestration are meaningless to the Responses API.
function responsesCallId(id: string): string {
  return normalizeToolCallId(id.split("__sig_", 1)[0]!);
}

function toolResultInputItem(msg: ToolResultMessage, targetModel?: ResponsesTargetModel): unknown {
  const [callId = msg.toolCallId] = msg.toolCallId.split("|");
  const parts: string[] = [];
  for (const b of msg.content) {
    if (b.type === "text") parts.push(sanitizeSurrogates(b.text));
    else if (b.type === "image") parts.push(`[image: ${b.mimeType}]`);
  }
  const text = parts.join("\n") || "(no tool output)";
  const output = msg.isError ? `[tool-error] ${text}` : text;
  const images = targetModel?.input?.includes("image")
    ? msg.content.filter((block) => block.type === "image")
    : [];
  return {
    type: "function_call_output",
    call_id: responsesCallId(callId),
    output: images.length === 0 ? output : [{ type: "input_text", text: output }, ...images.map(inputImage)],
  };
}

/**
 * Serialize a pi Context into Responses `input[]`. System prompt becomes a
 * leading `system` role item; the rest map per role. Empty assistant shells
 * (no thinking/text/tool) contribute nothing.
 */
export function toResponsesInput(
  context: Context | TranscriptContext,
  targetModel?: ResponsesTargetModel,
): unknown[] {
  const items: unknown[] = [];
  const { leadingSystem, rest } = splitLeadingSystem(context);
  if (leadingSystem.length > 0) items.push({ role: "system", content: leadingSystem });

  let msgIndex = 0;
  for (const msg of rest) {
    const role = (msg as { role: string }).role;
    if (role === "user") items.push(userInputItem(msg as UserMessage));
    else if (role === "assistant") {
      const assistant = msg as AssistantMessage;
      if (assistant.stopReason !== "error" && assistant.stopReason !== "aborted") {
        pushAssistantItems(items, assistant, msgIndex, targetModel);
      }
    } else if (role === "toolResult") items.push(toolResultInputItem(msg as ToolResultMessage, targetModel));
    else if (role === "system") {
      const update = sanitizeSurrogates(renderSystemMessageUpdate(msg as SystemMessage));
      if (update.length > 0) items.push({ role: "system", content: update });
    } else if (role === "developer") {
      items.push({ role: "system", content: flattenText((msg as { content: unknown }).content) });
    }
    msgIndex++;
  }
  return items;
}
