// Non-streaming chat path — chatCompletion() → synthetic pi events.
//
// In M2 every model routes through this path (M3 adds true streaming for
// models with `version.streamingSupported === true`).
//
// The generator emits, for a plain text response:
//   start → text_start → text_delta → text_end → done
// With reasoning content, a thinking triple is inserted before the text.
// With tool calls, one toolcall_start/end pair per call is emitted.

import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type JsonObject,
  type Model,
  type SimpleStreamOptions,
  type StreamOptions,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type Tool,
  type TranscriptContext,
  calculateCost,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { parseServiceKey } from "./config.ts";
import { AiCoreClient } from "./http.ts";
import { explainOrchestrationError } from "./errors.ts";
import { log } from "./log.ts";
import { PROVIDER_ID, SAP_AI_CORE_API, type SapAiCoreModel, sapModelName } from "./mapping.ts";
import { resolveContextTools, splitHistory } from "./messages.ts";
import {
  buildCompletionPostRequest,
  completionPath,
  type CompletionPostResponse,
  type OrchestrationModuleConfig,
  type OrchestrationTool,
  extractResponseError,
  getContent,
  getFinishReason,
  getReasoningContent,
  getRequestId,
  getToolCalls,
  getTokenUsage,
} from "./orchestration.ts";
import { buildReasoningParams } from "./reasoning.ts";

/** Emitted from options.apiKey by pi's auth pipeline (stringified BTP key). */
function extractServiceKey(options: { apiKey?: string } | undefined) {
  if (!options?.apiKey) throw new Error("SAP AI Core: no credential resolved");
  return parseServiceKey(options.apiKey);
}

/** Pull the resource group out of options.env (provider-scoped). */
function extractResourceGroup(options: { env?: Record<string, string> } | undefined): string {
  return options?.env?.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
}

/** Translate pi Tool[] to orchestration wire-format tools. */
export function toOrchestrationTools(tools: readonly Tool<any>[] | undefined): OrchestrationTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map<OrchestrationTool>((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      // pi's Tool.parameters is a typebox schema; typebox schemas ARE JSON Schema.
      parameters: (tool as any).parameters,
    },
  }));
}

/**
 * Build the OrchestrationModuleConfig from a pi Model + Context + options.
 * The wire model name comes from the persisted model record so that a
 * collision-preserved SAP-native id still targets the right upstream.
 */
export function buildOrchestrationConfig(
  model: SapAiCoreModel,
  context: Context | TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): OrchestrationModuleConfig {
  const wireName = sapModelName(model);
  const params: Record<string, unknown> = {};
  const reasoning = buildReasoningParams((options as SimpleStreamOptions | undefined)?.reasoning);
  const desiredMax = options?.maxTokens ?? model.maxTokens ?? 4096;
  // When reasoning is on, respect the reasoning floor so Claude thinking
  // has budget room. When it's off, honor the caller's max_tokens.
  params.max_tokens = reasoning.reasoning_effort
    ? Math.max(desiredMax, reasoning.suggestedMinMaxTokens ?? 0)
    : desiredMax;
  if (options?.temperature !== undefined) params.temperature = options.temperature;
  if ((options as SimpleStreamOptions | undefined)?.samplingParams) {
    Object.assign(params, (options as SimpleStreamOptions).samplingParams);
  }
  if (reasoning.reasoning_effort) params.reasoning_effort = reasoning.reasoning_effort;

  const tools = toOrchestrationTools(resolveContextTools(context));
  const cfg: OrchestrationModuleConfig = {
    promptTemplating: {
      model: {
        name: wireName as any,
        params: params as any,
      },
      prompt: {
        template: [],
        // tools / response_format live on the prompt module in v2
        ...(tools ? { tools } : {}),
      } as any,
    },
  };
  return cfg;
}

// ---------- output shell ------------------------------------------------

function makeAssistantShell(model: Model<typeof SAP_AI_CORE_API>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending" as StopReason,
    timestamp: Date.now(),
  };
}

function mapFinishReason(raw: string | undefined): StopReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "function_call":
      return "toolUse";
    case "content_filter":
      return "stop"; // no dedicated StopReason for content filter; stop is safest
    default:
      return "stop";
  }
}

// ---------- the streamer ------------------------------------------------

/**
 * Non-streaming implementation used in M2. Even though the underlying API
 * call is a single request/response, we synthesize the full pi event
 * lifecycle so downstream code can't tell the difference.
 */
export function streamNonStreaming(
  model: Model<typeof SAP_AI_CORE_API>,
  context: TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output = makeAssistantShell(model);

  (async () => {
    // Fast-path: aborted before we start.
    if (options?.signal?.aborted) {
      output.stopReason = "aborted";
      output.errorMessage = "aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
      stream.end(output);
      return;
    }

    const rg = extractResourceGroup(options as any);
    try {
      stream.push({ type: "start", partial: { ...output } });

      const key = extractServiceKey(options as any);
      const client = new AiCoreClient(key);

      const cfg = buildOrchestrationConfig(model, context, options);
      const deploymentId = await client.resolveOrchestrationDeploymentId(rg, options?.signal);
      const { messagesHistory, messages } = splitHistory(context, model);

      let body: unknown = buildCompletionPostRequest(
        cfg,
        { messagesHistory: messagesHistory as any, messages: messages as any },
        false,
      );
      const nextBody = await options?.onPayload?.(body, model);
      if (nextBody !== undefined) body = nextBody;

      const response = await client.post<unknown, CompletionPostResponse>(
        completionPath(deploymentId),
        rg,
        body,
        {
          signal: options?.signal,
          onResponse: (providerResponse) =>
            options?.onResponse?.(providerResponse, model),
        },
      );
      await options?.onProviderStreamEvent?.(response, model);

      // Same trick as the streaming path: HTTP-200 responses can still
      // carry an orchestration `error` field with an actionable message.
      const embeddedErr = extractResponseError(response);
      if (embeddedErr) throw embeddedErr;

      if (options?.signal?.aborted) {
        output.stopReason = "aborted";
        output.errorMessage = "aborted";
        stream.push({ type: "error", reason: "aborted", error: output });
        stream.end(output);
        return;
      }

      // ----- reasoning content ------------------------------------------
      const reasoningTexts = getReasoningContent(response);
      if (reasoningTexts && reasoningTexts.length > 0) {
        for (const rc of reasoningTexts) {
          const block: ThinkingContent = { type: "thinking", thinking: rc };
          output.content.push(block);
          const idx = output.content.length - 1;
          stream.push({ type: "thinking_start", contentIndex: idx, partial: { ...output } });
          stream.push({ type: "thinking_delta", contentIndex: idx, delta: rc, partial: { ...output } });
          stream.push({ type: "thinking_end", contentIndex: idx, content: rc, partial: { ...output } });
        }
      }

      // ----- text content -----------------------------------------------
      const text = getContent(response);
      if (text && text.length > 0) {
        const block: TextContent = { type: "text", text };
        output.content.push(block);
        const idx = output.content.length - 1;
        stream.push({ type: "text_start", contentIndex: idx, partial: { ...output } });
        stream.push({ type: "text_delta", contentIndex: idx, delta: text, partial: { ...output } });
        stream.push({ type: "text_end", contentIndex: idx, content: text, partial: { ...output } });
      }

      // ----- tool calls -------------------------------------------------
      const toolCalls = getToolCalls(response);
      if (toolCalls && toolCalls.length > 0) {
        for (const tc of toolCalls) {
          let args: JsonObject = {};
          try {
            args = JSON.parse(tc.function.arguments || "{}");
          } catch (err) {
            log(`toolcall args JSON parse failed: ${(err as Error).message}`);
          }
          const block: ToolCall = {
            type: "toolCall",
            id: tc.id,
            name: tc.function.name,
            arguments: args,
          };
          output.content.push(block);
          const idx = output.content.length - 1;
          stream.push({ type: "toolcall_start", contentIndex: idx, partial: { ...output } });
          stream.push({
            type: "toolcall_delta",
            contentIndex: idx,
            delta: tc.function.arguments || "",
            partial: { ...output },
          });
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: { ...output } });
        }
      }

      // ----- usage + cost -----------------------------------------------
      const usage = getTokenUsage(response);
      if (usage) {
        const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
        const cacheCreation = usage.prompt_tokens_details?.cache_creation_tokens ?? 0;
        output.usage.input = Math.max(0, (usage.prompt_tokens ?? 0) - cached);
        output.usage.output = usage.completion_tokens ?? 0;
        output.usage.cacheRead = cached;
        output.usage.cacheWrite = cacheCreation;
        output.usage.totalTokens =
          output.usage.input +
          output.usage.output +
          output.usage.cacheRead +
          output.usage.cacheWrite;
      }
      calculateCost(model, output.usage);

      // ----- finish + done ---------------------------------------------
      output.responseId = getRequestId(response) ?? undefined;
      output.stopReason =
        toolCalls && toolCalls.length > 0
          ? "toolUse"
          : mapFinishReason(getFinishReason(response));
      output.timestamp = Date.now();
      // For `done`, StopReason must be a terminal non-error kind.
      const doneReason: "length" | "stop" | "toolUse" | "deferred" =
        output.stopReason === "length" ||
        output.stopReason === "toolUse" ||
        output.stopReason === "deferred"
          ? output.stopReason
          : "stop";
      stream.push({ type: "done", reason: doneReason, message: output });
      stream.end(output);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = explainOrchestrationError(message, model, rg);
      stream.push({ type: "error", reason: output.stopReason as any, error: output });
      stream.end(output);
    }
  })();

  return stream;
}
