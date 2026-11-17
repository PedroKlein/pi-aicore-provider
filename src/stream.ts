// True streaming path for models with version.streamingSupported === true.
// Iterates the OrchestrationStream response and emits pi events as chunks
// arrive. Non-supported models are routed to the non-streaming path.
//
// Downgrade rule (per plan): if `client.stream()` returns a 400 that says
// "stream not supported", flip a per-session flag so subsequent requests to
// that model go through non-stream. The flag is scoped to a single Node
// process — pi restart clears it.

import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ProviderStreams,
  type SimpleStreamOptions,
  type StreamOptions,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  calculateCost,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { parseServiceKey } from "./config.ts";
import { AiCoreClient } from "./http.ts";
import { explainOrchestrationError } from "./errors.ts";
import { log } from "./log.ts";
import { SAP_AI_CORE_API, type SapAiCoreModel } from "./mapping.ts";
import { splitHistory } from "./messages.ts";
import { buildOrchestrationConfig, streamNonStreaming } from "./non-stream.ts";
import { streamResponses } from "./responses-stream.ts";
import {
  buildCompletionPostRequest,
  completionPath,
  type CompletionPostResponseStreaming,
  extractChunkError,
  getChunkFinishReason,
  getChunkRequestId,
  getChunkTokenUsage,
  getDeltaContent,
  getDeltaReasoningContent,
  getDeltaToolCalls,
} from "./orchestration.ts";

/**
 * Per-process downgrade cache. Once a model reports "streaming not
 * supported" via a 400, it goes through non-stream for the rest of this
 * process's lifetime.
 */
const downgradedModels = new Set<string>();

/** Test-only. */
export function _resetStreamDowngradesForTests(): void {
  downgradedModels.clear();
}

/** Returns true if this model is currently down-graded to non-streaming. */
export function isModelDowngraded(modelId: string): boolean {
  return downgradedModels.has(modelId);
}

/** True when the mapped model advertises streamingSupported. */
function modelSupportsStreaming(model: Model<typeof SAP_AI_CORE_API>): boolean {
  const advertised = (model as any).streamingSupported;
  // Default to true when the field is absent (all live tenant models
  // report streamingSupported=true in the v1 field, so absence means
  // "unspecified — try it"). If a runtime 400 says otherwise we downgrade.
  return advertised !== false;
}

function makeShell(model: Model<typeof SAP_AI_CORE_API>): AssistantMessage {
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
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function mapFinish(raw: string | undefined, hadToolCalls: boolean): StopReason {
  if (hadToolCalls) return "toolUse";
  switch (raw) {
    case "length":
    case "max_tokens":
      return "length";
    case "tool_calls":
    case "function_call":
      return "toolUse";
    default:
      return "stop";
  }
}

interface ToolCallAcc {
  id?: string;
  name?: string;
  argsJson: string;
  emittedStart: boolean;
  piIndex: number;
}

/**
 * True SSE streamer. Signal aborts stop iteration; downgrade errors flip
 * the per-session cache and re-run through non-streaming (once).
 */
function streamStreaming(
  model: Model<typeof SAP_AI_CORE_API>,
  context: TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const output = makeShell(model);

  (async () => {
    if (options?.signal?.aborted) {
      output.stopReason = "aborted";
      output.errorMessage = "aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
      stream.end(output);
      return;
    }
    const rg = (options as any)?.env?.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
    try {
      stream.push({ type: "start", partial: { ...output } });

      if (!options?.apiKey) throw new Error("SAP AI Core: no credential resolved");
      const key = parseServiceKey(options.apiKey);
      const client = new AiCoreClient(key);

      const cfg = buildOrchestrationConfig(model, context, options);
      const deploymentId = await client.resolveOrchestrationDeploymentId(rg, options?.signal);
      const { messagesHistory, messages } = splitHistory(context, model);

      let body: unknown = buildCompletionPostRequest(
        cfg,
        { messagesHistory: messagesHistory as any, messages: messages as any },
        true,
      );
      const nextBody = await options?.onPayload?.(body, model);
      if (nextBody !== undefined) body = nextBody;

      const chunks = await client.postStream(
        completionPath(deploymentId),
        rg,
        body,
        {
          signal: options?.signal,
          onResponse: (response) => options?.onResponse?.(response, model),
        },
      );

      // Per-content-index accumulators.
      let textIndex: number | undefined; // pi content index of the accumulating text block
      let thinkingIndex: number | undefined;
      const toolAcc = new Map<number, ToolCallAcc>();

      // Latched from streaming chunks and applied at the end.
      let latchedFinishReason: string | undefined;
      let latchedUsage: ReturnType<typeof getChunkTokenUsage>;
      let latchedRequestId: string | undefined;

      for await (const raw of chunks) {
        await options?.onProviderStreamEvent?.(raw, model);
        if (options?.signal?.aborted) {
          output.stopReason = "aborted";
          output.errorMessage = "aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
          stream.end(output);
          return;
        }

        const chunk = raw as CompletionPostResponseStreaming;

        // --- surface embedded errors early ---
        // Some 4xx/5xx conditions arrive as SSE chunks with an `error`
        // field (HTTP transport is still 200). Silently dropping those
        // caused empty replies for e.g. gpt-5.5:high with tools.
        const embeddedErr = extractChunkError(chunk);
        if (embeddedErr) throw embeddedErr;

        // --- reasoning delta ---
        const reasoningDeltas = getDeltaReasoningContent(chunk);
        if (reasoningDeltas && reasoningDeltas.length > 0) {
          const delta = reasoningDeltas.join("");
          if (delta.length > 0) {
            if (thinkingIndex === undefined) {
              const block: ThinkingContent = { type: "thinking", thinking: "" };
              output.content.push(block);
              thinkingIndex = output.content.length - 1;
              stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: { ...output } });
            }
            (output.content[thinkingIndex] as ThinkingContent).thinking += delta;
            stream.push({
              type: "thinking_delta",
              contentIndex: thinkingIndex,
              delta,
              partial: { ...output },
            });
          }
        }

        // --- text delta ---
        const textDelta = getDeltaContent(chunk);
        if (textDelta && textDelta.length > 0) {
          // Close the thinking block on first text.
          if (thinkingIndex !== undefined) {
            stream.push({
              type: "thinking_end",
              contentIndex: thinkingIndex,
              content: (output.content[thinkingIndex] as ThinkingContent).thinking,
              partial: { ...output },
            });
            thinkingIndex = undefined;
          }
          if (textIndex === undefined) {
            const block: TextContent = { type: "text", text: "" };
            output.content.push(block);
            textIndex = output.content.length - 1;
            stream.push({ type: "text_start", contentIndex: textIndex, partial: { ...output } });
          }
          (output.content[textIndex] as TextContent).text += textDelta;
          stream.push({
            type: "text_delta",
            contentIndex: textIndex,
            delta: textDelta,
            partial: { ...output },
          });
        }

        // --- tool call deltas ---
        const toolDeltas = getDeltaToolCalls(chunk);
        if (toolDeltas && toolDeltas.length > 0) {
          // Close any open text block (tool calls follow text in orchestration).
          if (textIndex !== undefined) {
            stream.push({
              type: "text_end",
              contentIndex: textIndex,
              content: (output.content[textIndex] as TextContent).text,
              partial: { ...output },
            });
            textIndex = undefined;
          }
          for (const td of toolDeltas) {
            const key = td.index;
            let acc = toolAcc.get(key);
            if (!acc) {
              acc = { argsJson: "", emittedStart: false, piIndex: -1 };
              toolAcc.set(key, acc);
            }
            if (td.id) acc.id = td.id;
            if (td.function?.name) acc.name = td.function.name;
            if (td.function?.arguments) acc.argsJson += td.function.arguments;

            if (!acc.emittedStart && acc.id && acc.name) {
              const block: ToolCall = {
                type: "toolCall",
                id: acc.id,
                name: acc.name,
                arguments: {},
              };
              output.content.push(block);
              acc.piIndex = output.content.length - 1;
              acc.emittedStart = true;
              stream.push({ type: "toolcall_start", contentIndex: acc.piIndex, partial: { ...output } });
            }
            if (td.function?.arguments && acc.emittedStart) {
              stream.push({
                type: "toolcall_delta",
                contentIndex: acc.piIndex,
                delta: td.function.arguments,
                partial: { ...output },
              });
              // Best-effort partial JSON parse
              try {
                const parsed = JSON.parse(acc.argsJson);
                (output.content[acc.piIndex] as ToolCall).arguments = parsed;
              } catch {
                /* still accumulating */
              }
            }
          }
        }

        // --- latch usage / finish_reason / request_id from any chunk ---
        const chunkUsage = getChunkTokenUsage(chunk);
        if (chunkUsage) latchedUsage = chunkUsage;
        const chunkFinish = getChunkFinishReason(chunk);
        if (chunkFinish) latchedFinishReason = chunkFinish;
        const chunkReqId = getChunkRequestId(chunk);
        if (chunkReqId) latchedRequestId = chunkReqId;
      }

      // Close any open blocks.
      if (thinkingIndex !== undefined) {
        stream.push({
          type: "thinking_end",
          contentIndex: thinkingIndex,
          content: (output.content[thinkingIndex] as ThinkingContent).thinking,
          partial: { ...output },
        });
      }
      if (textIndex !== undefined) {
        stream.push({
          type: "text_end",
          contentIndex: textIndex,
          content: (output.content[textIndex] as TextContent).text,
          partial: { ...output },
        });
      }
      for (const acc of toolAcc.values()) {
        if (!acc.emittedStart) continue;
        const block = output.content[acc.piIndex] as ToolCall;
        // Final parse attempt
        try {
          block.arguments = JSON.parse(acc.argsJson || "{}");
        } catch (err) {
          log(`streaming toolcall JSON parse failed for '${block.name}': ${(err as Error).message}`);
        }
        stream.push({ type: "toolcall_end", contentIndex: acc.piIndex, toolCall: block, partial: { ...output } });
      }

      // Usage + cost + finish.
      const usage = latchedUsage;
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

      output.responseId = latchedRequestId ?? undefined;
      output.stopReason = mapFinish(latchedFinishReason, toolAcc.size > 0);
      output.timestamp = Date.now();
      const doneReason: "length" | "stop" | "toolUse" | "deferred" =
        output.stopReason === "length" ||
        output.stopReason === "toolUse" ||
        output.stopReason === "deferred"
          ? output.stopReason
          : "stop";
      stream.push({ type: "done", reason: doneReason, message: output });
      stream.end(output);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      // Detect the "streaming not supported" case → downgrade + retry non-stream.
      if (/stream.*not.*supported|not.*support.*stream/i.test(rawMsg)) {
        downgradedModels.add(model.id);
        log(`streaming not supported for '${model.id}' — downgrading to non-stream for this session`);
        // Re-issue via non-stream. We haven't emitted terminal events yet
        // (we're in the error branch), so hand off cleanly.
        try {
          const inner = streamNonStreaming(model, context, options);
          for await (const evt of inner) {
            stream.push(evt);
          }
          stream.end(output);
          return;
        } catch (retryErr) {
          const m = retryErr instanceof Error ? retryErr.message : String(retryErr);
          output.stopReason = "error";
          output.errorMessage = m;
          stream.push({ type: "error", reason: "error", error: output });
          stream.end(output);
          return;
        }
      }
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = explainOrchestrationError(rawMsg, model, rg);
      stream.push({ type: "error", reason: output.stopReason as any, error: output });
      stream.end(output);
    }
  })();

  return stream;
}

/**
 * Per-turn route decision.
 *
 *   - `responses`  : OpenAI model with a running foundation deployment.
 *   - `nonstream`  : model doesn't stream (or was downgraded).
 *   - `stream`     : default orchestration SSE.
 */
export function chooseRoute(model: SapAiCoreModel): "responses" | "stream" | "nonstream" {
  if (model.responsesDeploymentId) {
    return "responses";
  }
  if (!modelSupportsStreaming(model) || isModelDowngraded(model.id)) {
    return "nonstream";
  }
  return "stream";
}

/**
 * Router. OpenAI models with a foundation deployment go to the Responses API;
 * everything else keeps the orchestration behaviour.
 */
function route(
  model: Model<typeof SAP_AI_CORE_API>,
  context: TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): AssistantMessageEventStream {
  switch (chooseRoute(model)) {
    case "responses":
      return streamResponses(model, context, options);
    case "nonstream":
      return streamNonStreaming(model, context, options);
    default:
      return streamStreaming(model, context, options);
  }
}

export const sapAiCoreStreams: ProviderStreams = {
  stream: route as any,
  streamSimple: route as any,
};
