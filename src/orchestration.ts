// Wire-format helpers for the SAP AI Core Orchestration API.
//
// The Orchestration completion endpoint at
//   POST /v2/inference/deployments/{deploymentId}/v2/completion
// takes a JSON body with a nested `config.modules.prompt_templating` shape
// and returns a `final_result` with `choices[].message`. This module holds
// the pure translation between the pi-facing types and that wire format.
//
// No SDK imports — the shapes below are equivalent to the pieces of
// `@sap-ai-sdk/orchestration` we actually use, hand-typed so the whole
// provider can run on a plain fetch.

// ---------- request-side types ------------------------------------------

/** Ends a cached prompt prefix at the block or tool that carries it. */
export interface CacheControl {
  type: "ephemeral";
  ttl?: "5m" | "1h";
}

/** ChatCompletionTool[] — same shape as OpenAI-style function calling. */
export interface OrchestrationTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: unknown; // JSON schema
  };
  cache_control?: CacheControl;
}

/** One entry in a prompt template — role-tagged content. */
export interface OrchestrationTemplateMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | Array<Record<string, unknown>>;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  reasoning_content?: Array<{ content: string }>;
  [k: string]: unknown;
}

/**
 * The internal `OrchestrationModuleConfig` shape our own code produces
 * (via `buildOrchestrationConfig` in `non-stream.ts`) — a superset of the
 * bits we serialise below. Kept minimal.
 */
export interface OrchestrationModuleConfig {
  promptTemplating: {
    model: { name: string; params: Record<string, unknown> };
    prompt: {
      template: OrchestrationTemplateMessage[];
      tools?: OrchestrationTool[];
      [k: string]: unknown;
    };
  };
  // Reserved for future modules (filtering / masking / grounding / translation);
  // we don't emit them today.
}

/** Pi-facing split-history payload. */
export interface CompletionRequestPayload {
  messagesHistory: OrchestrationTemplateMessage[];
  messages: OrchestrationTemplateMessage[];
  placeholderValues?: Record<string, unknown>;
}

/**
 * Serialize an `OrchestrationModuleConfig` + request into the JSON body the
 * completion endpoint expects. Mirrors the SDK's
 * `constructCompletionPostRequest` for our subset of features:
 *
 *   * Single module config (no fallback list)
 *   * Local `Template` (not `TemplateRef`) — messages get merged into
 *     `prompt.template`, `messagesHistory` goes into `messages_history`
 *   * When `stream` is true, `config.stream = { enabled: true }` and the
 *     `stream_options: { include_usage: true }` param is added to the
 *     prompt-templating model params.
 */
export function buildCompletionPostRequest(
  moduleConfig: OrchestrationModuleConfig,
  request: CompletionRequestPayload,
  stream: boolean,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    ...moduleConfig.promptTemplating.model.params,
  };
  if (stream) {
    params.stream_options = {
      ...((params.stream_options as Record<string, unknown> | undefined) ?? {}),
      include_usage: true,
    };
  }
  const promptTemplating = {
    model: {
      ...moduleConfig.promptTemplating.model,
      params,
    },
    prompt: {
      ...moduleConfig.promptTemplating.prompt,
      template: [
        ...(moduleConfig.promptTemplating.prompt.template ?? []),
        ...request.messages,
      ],
    },
  };

  const modules = { prompt_templating: promptTemplating };
  const config = stream
    ? { stream: { enabled: true }, modules }
    : { modules };

  return {
    messages_history: request.messagesHistory ?? [],
    placeholder_values: request.placeholderValues ?? {},
    config,
  };
}

// ---------- response-side types + helpers -------------------------------

/** Claude signs its thinking; a replay without the signature reads less of the prompt from cache. */
export interface ReasoningBlock {
  content?: string;
  signature?: string;
}

/** LlmChoice shape from the completion response. */
export interface OrchestrationChoice {
  index?: number;
  finish_reason?: string;
  message?: {
    role?: string;
    content?: string;
    tool_calls?: Array<{
      id: string;
      type?: "function";
      function: { name: string; arguments: string };
    }>;
    reasoning_content?: ReasoningBlock[];
  };
  // Streaming chunk delta lives on `.delta`, same field shapes.
  delta?: OrchestrationChoice["message"] & {
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: "function";
      function?: { name?: string; arguments?: string };
    }>;
  };
}

/** TokenUsage — matches OpenAI-style usage. */
export interface OrchestrationTokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_creation_tokens?: number;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

/** Non-streaming completion response envelope. */
export interface CompletionPostResponse {
  request_id?: string;
  final_result: {
    choices: OrchestrationChoice[];
    usage?: OrchestrationTokenUsage;
    [k: string]: unknown;
  };
  intermediate_failures?: unknown[];
  [k: string]: unknown;
}

/** Streaming chunk envelope (each `data: {...}` payload). */
export interface CompletionPostResponseStreaming {
  request_id?: string;
  final_result?: {
    choices?: OrchestrationChoice[];
    usage?: OrchestrationTokenUsage;
    [k: string]: unknown;
  };
  orchestration_result?: {
    choices?: OrchestrationChoice[];
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

// ---- non-stream accessors ----

function firstChoice(resp: CompletionPostResponse, i = 0): OrchestrationChoice | undefined {
  return resp.final_result?.choices?.find((c) => (c.index ?? 0) === i);
}

export function getContent(resp: CompletionPostResponse, i = 0): string | undefined {
  return firstChoice(resp, i)?.message?.content ?? undefined;
}

export function getReasoningContent(
  resp: CompletionPostResponse,
  i = 0,
): ReasoningBlock[] | undefined {
  return firstChoice(resp, i)?.message?.reasoning_content;
}

export function getToolCalls(
  resp: CompletionPostResponse,
  i = 0,
): Array<{ id: string; function: { name: string; arguments: string } }> | undefined {
  return firstChoice(resp, i)?.message?.tool_calls?.map((tc) => ({
    id: tc.id,
    function: { name: tc.function.name, arguments: tc.function.arguments },
  }));
}

export function getFinishReason(resp: CompletionPostResponse, i = 0): string | undefined {
  return firstChoice(resp, i)?.finish_reason;
}

export function getRequestId(resp: CompletionPostResponse): string | undefined {
  return resp.request_id;
}

export function getTokenUsage(resp: CompletionPostResponse): OrchestrationTokenUsage | undefined {
  return resp.final_result?.usage;
}

// ---- stream chunk accessors ----

/** Union of streaming chunk shapes we've seen — orchestration can emit
 *  either `final_result.choices[].delta` or `orchestration_result.choices[].delta`
 *  depending on module composition. Merge both here. */
function chunkChoice(
  chunk: CompletionPostResponseStreaming,
  i = 0,
): OrchestrationChoice | undefined {
  const list =
    chunk.final_result?.choices ?? chunk.orchestration_result?.choices ?? [];
  return list.find((c) => (c.index ?? 0) === i);
}

export function getDeltaContent(
  chunk: CompletionPostResponseStreaming,
  i = 0,
): string | undefined {
  return chunkChoice(chunk, i)?.delta?.content ?? undefined;
}

export function getDeltaReasoningContent(
  chunk: CompletionPostResponseStreaming,
  i = 0,
): ReasoningBlock[] | undefined {
  return chunkChoice(chunk, i)?.delta?.reasoning_content;
}

export function getDeltaToolCalls(
  chunk: CompletionPostResponseStreaming,
  i = 0,
): Array<{
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}> | undefined {
  return chunkChoice(chunk, i)?.delta?.tool_calls;
}

export function getChunkFinishReason(
  chunk: CompletionPostResponseStreaming,
  i = 0,
): string | undefined {
  return chunkChoice(chunk, i)?.finish_reason;
}

export function getChunkTokenUsage(
  chunk: CompletionPostResponseStreaming,
): OrchestrationTokenUsage | undefined {
  return chunk.final_result?.usage;
}

export function getChunkRequestId(
  chunk: CompletionPostResponseStreaming,
): string | undefined {
  return chunk.request_id;
}

/**
 * Some orchestration errors arrive as SSE chunks with an `error` field
 * (e.g. "Function tools with reasoning_effort are not supported for X").
 * The HTTP transport returns 200 in these cases, so callers must scan for
 * embedded errors themselves.
 */
export function extractChunkError(chunk: unknown): Error | undefined {
  if (!chunk || typeof chunk !== "object") return undefined;
  const err = (chunk as { error?: unknown }).error;
  if (!err || typeof err !== "object") return undefined;
  const msg = (err as { message?: string }).message;
  const code = (err as { code?: number }).code;
  const location = (err as { location?: string }).location;
  const parts: string[] = [];
  if (code !== undefined) parts.push(String(code));
  if (location) parts.push(location);
  const prefix = parts.length ? parts.join(" ") + ": " : "";
  return new Error(`SAP AI Core orchestration error: ${prefix}${msg ?? "unknown error"}`);
}

/** Non-stream response can carry a top-level error field the same way. */
export function extractResponseError(resp: unknown): Error | undefined {
  return extractChunkError(resp);
}

// ---------- completion URL ---------------------------------------------

/** Path (relative to `/v2/`) for orchestration completions on a deployment. */
export function completionPath(deploymentId: string): string {
  return `inference/deployments/${encodeURIComponent(deploymentId)}/v2/completion`;
}
