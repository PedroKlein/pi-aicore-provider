// Foundation-models Responses API streamer.
//
// This is the thinking+tools path for OpenAI models (docs/responses-api.md).
// We own the whole conversion here rather than importing pi-ai's internal
// `openai-responses-shared` converters: pi's runtime aliases the entire
// `@earendil-works/pi-ai` package to a single compat file, so its `./api/*`
// subpaths are NOT importable at load time. The logic below is a faithful port
// of pi-ai's Responses conversion for the subset GPT-5.x thinking+tools needs.
//
// Correctness-critical conventions (mirrored from pi-ai):
//   - reasoning replay: `ThinkingContent.thinkingSignature` = the whole
//     reasoning output item as JSON (id + encrypted_content + summary),
//     replayed verbatim so store:false multi-turn continuity works.
//   - tool-call id encoded `call_id|fc_itemId`.
//   - Azure may omit `encrypted_content` from `output_item.done`; backfill it
//     from the terminal `response.completed`.

import {
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type StreamOptions,
  type TextContent,
  type ThinkingContent,
  type ThinkingLevel,
  type ToolCall,
  type TranscriptContext,
  calculateCost,
  createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { parseServiceKey } from "./config.ts";
import { AiCoreClient } from "./http.ts";
import { log } from "./log.ts";
import { SAP_AI_CORE_API, type SapAiCoreModel, sapModelName } from "./mapping.ts";
import { REASONING_MAX_TOKENS_FLOOR } from "./reasoning.ts";
import { resolveContextTools } from "./messages.ts";
import { responsesPath, toResponsesInput, toResponsesTools } from "./responses.ts";

/** OpenAI Responses rejects max_output_tokens below 16. */
const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;

/** The subset of AiCoreClient we depend on — narrowed so tests can inject a fake. */
export interface ResponsesStreamClient {
  postStream<TReq>(
    path: string,
    resourceGroup: string,
    body: TReq,
    opts?: {
      signal?: AbortSignal;
      onResponse?: (response: {
        status: number;
        headers: Record<string, string>;
      }) => void | Promise<void>;
    },
  ): Promise<AsyncIterable<unknown>>;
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

function reasoningLevel(options?: SimpleStreamOptions | StreamOptions): ThinkingLevel | undefined {
  const level = (options as SimpleStreamOptions | undefined)?.reasoning;
  return level && level !== ("off" as ThinkingLevel) ? level : undefined;
}

/**
 * Build the `/v1/responses` request body. Sets the SAP wire model *name* (the
 * deployment id is in the URL) and always `store:false` (stateless replay).
 */
export function buildResponsesParams(
  model: SapAiCoreModel,
  context: Context | TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    model: sapModelName(model),
    input: toResponsesInput(context, model),
    stream: true,
    store: false,
  };

  const level = reasoningLevel(options);
  const desiredMax = options?.maxTokens ?? model.maxTokens ?? 4096;
  if (model.reasoning && level) {
    const effort = model.thinkingLevelMap?.[level] ?? level;
    params.reasoning = { effort, summary: "auto" };
    params.include = ["reasoning.encrypted_content"];
    // On the Responses API, max_output_tokens also covers reasoning tokens.
    params.max_output_tokens = Math.max(desiredMax, REASONING_MAX_TOKENS_FLOOR);
  } else {
    params.max_output_tokens = Math.max(desiredMax, OPENAI_RESPONSES_MIN_OUTPUT_TOKENS);
  }

  if (options?.temperature !== undefined) params.temperature = options.temperature;

  const tools = toResponsesTools(resolveContextTools(context));
  if (tools && tools.length > 0) params.tools = tools;

  const sampling = (options as SimpleStreamOptions | undefined)?.samplingParams;
  if (sampling) Object.assign(params, sampling);

  return params;
}

// ---------- SSE → pi events (ported from pi-ai processResponsesStream) -----

type Slot =
  | { kind: "thinking"; contentIndex: number }
  | { kind: "text"; contentIndex: number }
  | { kind: "tool"; contentIndex: number; argsBuf: string };

function mapResponsesStatus(status: unknown, incompleteReason: string | undefined): StopReason {
  if (status === "incomplete") return incompleteReason === "max_output_tokens" ? "length" : "stop";
  return "stop";
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function isJson(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function contentFilterDiagnostic(value: unknown): Record<string, unknown> {
  const entries = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const sources = new Set<string>();
  const categories = new Map<string, Record<string, unknown>>();
  const raw: Array<Record<string, string>> = [];
  let blocked = 0;

  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!current || typeof current !== "object") return;
    const record = current as Record<string, unknown>;
    if (record.blocked === true) blocked++;
    if (record.source_type === "prompt" || record.source_type === "completion") {
      sources.add(record.source_type);
    }
    if (record.content_filter_results && typeof record.content_filter_results === "object") {
      for (const [category, detail] of Object.entries(record.content_filter_results as Record<string, unknown>)) {
        if (!detail || typeof detail !== "object") continue;
        const result = detail as Record<string, unknown>;
        categories.set(category, {
          category,
          ...(typeof result.detected === "boolean" ? { detected: result.detected } : {}),
          ...(typeof result.filtered === "boolean" ? { filtered: result.filtered } : {}),
          ...(typeof result.severity === "string" ? { severity: result.severity } : {}),
        });
      }
    }
    if (Array.isArray(record.content_filter_raw)) {
      for (const item of record.content_filter_raw) {
        if (!item || typeof item !== "object") continue;
        const rawItem = item as Record<string, unknown>;
        const diagnostic = {
          ...(typeof rawItem.action === "string" ? { action: rawItem.action } : {}),
          ...(typeof rawItem.label === "string" ? { label: rawItem.label } : {}),
        };
        if (Object.keys(diagnostic).length > 0) raw.push(diagnostic);
      }
    }
    for (const [key, nested] of Object.entries(record)) {
      if (key !== "content_filter_results" && key !== "content_filter_raw") visit(nested);
    }
  };
  visit(value);

  return {
    entries: entries.length,
    blocked,
    sources: [...sources].sort(),
    categories: [...categories.values()].sort((a, b) => String(a.category).localeCompare(String(b.category))),
    raw,
  };
}

function usageDiagnostic(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const outputDetails = usage.output_tokens_details && typeof usage.output_tokens_details === "object"
    ? usage.output_tokens_details as Record<string, unknown>
    : {};
  return {
    ...(typeof usage.input_tokens === "number" ? { inputTokens: usage.input_tokens } : {}),
    ...(typeof usage.output_tokens === "number" ? { outputTokens: usage.output_tokens } : {}),
    ...(typeof usage.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {}),
    ...(typeof outputDetails.reasoning_tokens === "number" ? { reasoningTokens: outputDetails.reasoning_tokens } : {}),
  };
}

function outputDiagnostic(item: any): Record<string, unknown> {
  const base = {
    ...(typeof item?.type === "string" ? { type: item.type } : {}),
    ...(typeof item?.id === "string" ? { id: item.id } : {}),
    ...(typeof item?.status === "string" ? { status: item.status } : {}),
  };
  if (item?.type === "reasoning") {
    return {
      ...base,
      summaryItems: Array.isArray(item.summary) ? item.summary.length : 0,
      encryptedContent: typeof item.encrypted_content === "string" && item.encrypted_content.length > 0,
    };
  }
  if (item?.type === "function_call") {
    return {
      ...base,
      ...(typeof item.call_id === "string" ? { callId: item.call_id } : {}),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      argumentsBytes: typeof item.arguments === "string" ? Buffer.byteLength(item.arguments) : 0,
      argumentsJson: isJson(item.arguments),
    };
  }
  return { ...base, fields: item && typeof item === "object" ? Object.keys(item).sort() : [] };
}

class DetailLessResponsesFailure extends Error {
  readonly diagnostic: Record<string, unknown>;

  constructor(event: any) {
    super("Responses API failed without upstream details");
    const response = event?.response;
    const output = Array.isArray(response?.output) ? response.output : [];
    this.diagnostic = {
      ...(typeof response?.id === "string" ? { responseId: response.id } : {}),
      ...(typeof response?.status === "string" ? { status: response.status } : {}),
      ...(typeof response?.model === "string" ? { model: response.model } : {}),
      ...(Number.isInteger(event?.sequence_number) ? { sequenceNumber: event.sequence_number } : {}),
      outputItems: output.length,
      outputTypes: [...new Set(output.map((item: any) => item?.type).filter((type: unknown): type is string => typeof type === "string"))],
      output: output.map(outputDiagnostic),
      ...(typeof response?.service_tier === "string" ? { serviceTier: response.service_tier } : {}),
      ...(response && Object.hasOwn(response, "content_filters")
        ? { contentFilters: contentFilterDiagnostic(response.content_filters) }
        : {}),
      ...(usageDiagnostic(response?.usage) ? { terminalUsage: usageDiagnostic(response.usage) } : {}),
      eventFields: Object.keys(event ?? {}).sort(),
      responseFields: response && typeof response === "object" ? Object.keys(response).sort() : [],
    };
  }
}

function requestDiagnostic(
  params: unknown,
  deploymentId: string,
  resourceGroup: string,
): Record<string, unknown> {
  const request = params && typeof params === "object" ? params as Record<string, unknown> : {};
  return {
    deploymentId,
    resourceGroup,
    inputItems: Array.isArray(request.input) ? request.input.length : 0,
    tools: Array.isArray(request.tools) ? request.tools.length : 0,
    requestBytes: jsonBytes(params),
    inputBytes: jsonBytes(Array.isArray(request.input) ? request.input : []),
    toolSchemaBytes: jsonBytes(Array.isArray(request.tools) ? request.tools : []),
    ...(typeof request.max_output_tokens === "number" ? { maxOutputTokens: request.max_output_tokens } : {}),
    ...(request.reasoning && typeof request.reasoning === "object" &&
    typeof (request.reasoning as Record<string, unknown>).effort === "string"
      ? { reasoningEffort: (request.reasoning as Record<string, unknown>).effort }
      : {}),
  };
}

function detailLessFailureDiagnostic(
  failure: DetailLessResponsesFailure,
  request: Record<string, unknown>,
): string {
  return `response_failed=${JSON.stringify(failure.diagnostic)}; request=${JSON.stringify(request)}`;
}

/**
 * Consume the Responses SSE event objects and drive the pi event stream +
 * assembled AssistantMessage. Mirrors pi-ai's processResponsesStream for the
 * reasoning / message / function_call item types.
 */
export async function processResponses(
  sse: AsyncIterable<unknown>,
  output: AssistantMessage,
  stream: AssistantMessageEventStream,
  model: Model<typeof SAP_AI_CORE_API>,
  options?: SimpleStreamOptions | StreamOptions,
): Promise<void> {
  const slots = new Map<number, Slot>();
  const reasoningById = new Map<string, ThinkingContent>();
  const pendingEvents: AssistantMessageEvent[] = [];
  let meaningfulOutput = false;

  const emit = (event: AssistantMessageEvent, meaningful = false): void => {
    if (meaningful && !meaningfulOutput) {
      meaningfulOutput = true;
      for (const pending of pendingEvents) stream.push(pending);
      pendingEvents.length = 0;
    }
    if (meaningfulOutput) stream.push(event);
    else pendingEvents.push(event);
  };

  emit({ type: "start", partial: output });

  const createSlot = (idx: number, item: any): void => {
    if (item?.type === "reasoning") {
      const block: ThinkingContent = { type: "thinking", thinking: "" };
      output.content.push(block);
      const contentIndex = output.content.length - 1;
      slots.set(idx, { kind: "thinking", contentIndex });
      emit({ type: "thinking_start", contentIndex, partial: output });
    } else if (item?.type === "message") {
      const block: TextContent = { type: "text", text: "" };
      output.content.push(block);
      const contentIndex = output.content.length - 1;
      slots.set(idx, { kind: "text", contentIndex });
      emit({ type: "text_start", contentIndex, partial: output });
    } else if (item?.type === "function_call") {
      const block: ToolCall = {
        type: "toolCall",
        id: `${item.call_id}|${item.id}`,
        name: item.name,
        arguments: {},
      };
      output.content.push(block);
      const contentIndex = output.content.length - 1;
      slots.set(idx, { kind: "tool", contentIndex, argsBuf: item.arguments || "" });
      emit({ type: "toolcall_start", contentIndex, partial: output });
    }
  };

  const finalizeItem = (idx: number, item: any): void => {
    const s = slots.get(idx);
    if (!s || !item) return;
    if (item.type === "reasoning" && s.kind === "thinking") {
      const block = output.content[s.contentIndex] as ThinkingContent;
      const summaryText = (item.summary ?? []).map((x: any) => x.text ?? "").join("\n\n");
      if (summaryText) block.thinking = summaryText;
      block.thinkingSignature = JSON.stringify(item);
      if (item.id) reasoningById.set(item.id, block);
      emit(
        { type: "thinking_end", contentIndex: s.contentIndex, content: block.thinking, partial: output },
        block.thinking.length > 0,
      );
      slots.delete(idx);
    } else if (item.type === "message" && s.kind === "text") {
      const block = output.content[s.contentIndex] as TextContent;
      block.text =
        (item.content ?? []).map((c: any) => (c.type === "output_text" ? c.text : (c.refusal ?? ""))).join("") ||
        block.text;
      if (typeof item.id === "string") block.textSignature = JSON.stringify({ v: 1, id: item.id });
      emit(
        { type: "text_end", contentIndex: s.contentIndex, content: block.text, partial: output },
        block.text.length > 0,
      );
      slots.delete(idx);
    } else if (item.type === "function_call" && s.kind === "tool") {
      const block = output.content[s.contentIndex] as ToolCall;
      try {
        block.arguments = JSON.parse(item.arguments || s.argsBuf || "{}");
      } catch (err) {
        log(`responses toolcall JSON parse failed for '${block.name}': ${(err as Error).message}`);
      }
      emit({ type: "toolcall_end", contentIndex: s.contentIndex, toolCall: block, partial: output });
      slots.delete(idx);
    }
  };

  const finalize = (response: any): void => {
    // Backfill encrypted_content into stored signatures if it was omitted from
    // output_item.done (Azure quirk) but present in the terminal response.
    for (const item of response?.output ?? []) {
      if (item?.type !== "reasoning" || !item.encrypted_content) continue;
      const block = reasoningById.get(item.id);
      if (!block?.thinkingSignature) continue;
      try {
        const stored = JSON.parse(block.thinkingSignature);
        if (!stored.encrypted_content) {
          stored.encrypted_content = item.encrypted_content;
          block.thinkingSignature = JSON.stringify(stored);
        }
      } catch {
        /* leave as-is */
      }
    }
    if (response?.id) output.responseId = response.id;
    const u = response?.usage;
    if (u) {
      const cached = u.input_tokens_details?.cached_tokens || 0;
      const cacheWrite = u.input_tokens_details?.cache_write_tokens || 0;
      output.usage.input = Math.max(0, (u.input_tokens || 0) - cached - cacheWrite);
      output.usage.output = u.output_tokens || 0;
      output.usage.cacheRead = cached;
      output.usage.cacheWrite = cacheWrite;
      output.usage.reasoning = u.output_tokens_details?.reasoning_tokens || 0;
      output.usage.totalTokens = u.total_tokens || output.usage.input + output.usage.output + cached + cacheWrite;
    }
    calculateCost(model, output.usage);
    const status = response?.status;
    const incompleteReason =
      typeof response?.incomplete_details?.reason === "string" ? response.incomplete_details.reason : undefined;
    output.rawStopReason = incompleteReason ? `${status}.${incompleteReason}` : status;
    output.stopReason = mapResponsesStatus(status, incompleteReason);
    if (output.content.some((b) => b.type === "toolCall") && output.stopReason === "stop") {
      output.stopReason = "toolUse";
    }
  };

  for await (const raw of sse) {
    await options?.onProviderStreamEvent?.(raw, model);
    const e = raw as any;
    switch (e?.type) {
      case "response.created":
        if (e.response?.id) output.responseId = e.response.id;
        break;
      case "response.output_item.added":
        createSlot(e.output_index, e.item);
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        const s = slots.get(e.output_index);
        if (!s || s.kind !== "thinking") break;
        (output.content[s.contentIndex] as ThinkingContent).thinking += e.delta ?? "";
        emit(
          { type: "thinking_delta", contentIndex: s.contentIndex, delta: e.delta ?? "", partial: output },
          Boolean(e.delta),
        );
        break;
      }
      case "response.reasoning_summary_part.done": {
        const s = slots.get(e.output_index);
        if (!s || s.kind !== "thinking") break;
        (output.content[s.contentIndex] as ThinkingContent).thinking += "\n\n";
        emit(
          { type: "thinking_delta", contentIndex: s.contentIndex, delta: "\n\n", partial: output },
          (output.content[s.contentIndex] as ThinkingContent).thinking.trim().length > 0,
        );
        break;
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        const s = slots.get(e.output_index);
        if (!s || s.kind !== "text") break;
        (output.content[s.contentIndex] as TextContent).text += e.delta ?? "";
        emit(
          { type: "text_delta", contentIndex: s.contentIndex, delta: e.delta ?? "", partial: output },
          Boolean(e.delta),
        );
        break;
      }
      case "response.function_call_arguments.delta": {
        const s = slots.get(e.output_index);
        if (!s || s.kind !== "tool") break;
        s.argsBuf += e.delta ?? "";
        try {
          (output.content[s.contentIndex] as ToolCall).arguments = JSON.parse(s.argsBuf);
        } catch {
          /* still accumulating */
        }
        emit({ type: "toolcall_delta", contentIndex: s.contentIndex, delta: e.delta ?? "", partial: output });
        break;
      }
      case "response.output_item.done":
        finalizeItem(e.output_index, e.item);
        break;
      case "response.completed":
      case "response.incomplete":
        finalize(e.response);
        break;
      case "error":
        throw new Error(`SAP AI Core Responses error ${e.code ?? ""}: ${e.message ?? "unknown error"}`);
      case "response.failed": {
        const err = e.response?.error;
        if (!err && !e.response?.incomplete_details) {
          if (meaningfulOutput) {
            for (const pending of pendingEvents) stream.push(pending);
            pendingEvents.length = 0;
          }
          throw new DetailLessResponsesFailure(e);
        }
        for (const pending of pendingEvents) stream.push(pending);
        pendingEvents.length = 0;
        throw new Error(`${err.code || "unknown"}: ${err.message || "no message"}`);
      }
      default:
        break;
    }
  }

  for (const pending of pendingEvents) stream.push(pending);
}

/**
 * IO core, injectable for tests. POSTs the Responses body to the deployment
 * and drives the SSE parser over our zero-dep iterator.
 */
export function streamResponsesWith(
  client: ResponsesStreamClient,
  deploymentId: string,
  resourceGroup: string,
  model: Model<typeof SAP_AI_CORE_API>,
  context: Context | TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  let output = makeShell(model);

  (async () => {
    if (options?.signal?.aborted) {
      output.stopReason = "aborted";
      output.errorMessage = "aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
      stream.end(output);
      return;
    }
    try {
      let params: unknown = buildResponsesParams(model, context, options);
      const nextParams = await options?.onPayload?.(params, model);
      if (nextParams !== undefined) params = nextParams;

      const request = requestDiagnostic(params, deploymentId, resourceGroup);
      try {
        const sse = await client.postStream(
          responsesPath(deploymentId),
          resourceGroup,
          params,
          {
            signal: options?.signal,
            onResponse: (response) => options?.onResponse?.(response, model),
          },
        );
        await processResponses(sse, output, stream, model, options);
      } catch (err) {
        if (err instanceof DetailLessResponsesFailure) {
          output.rawStopReason = detailLessFailureDiagnostic(err, request);
          log(`${err.message}; ${output.rawStopReason}`);
        }
        throw err;
      }

      if (options?.signal?.aborted) throw new Error("aborted");
      if (output.stopReason === "pending") {
        throw new Error("SAP AI Core Responses stream ended without a stop reason");
      }
      if (output.stopReason === "aborted" || output.stopReason === "error") {
        throw new Error(output.errorMessage || "unknown error");
      }

      stream.push({
        type: "done",
        reason: output.stopReason as "stop" | "length" | "toolUse" | "deferred",
        message: output,
      });
      stream.end(output);
    } catch (err) {
      output.stopReason = (options?.signal?.aborted ? "aborted" : "error") as StopReason;
      output.errorMessage = err instanceof Error ? err.message : String(err);
      stream.push({ type: "error", reason: output.stopReason as any, error: output });
      stream.end(output);
    }
  })();

  return stream;
}

/**
 * Public entry: resolve the credential, resource group, and foundation
 * deployment, then delegate to the IO core. Returns an error stream (never
 * throws synchronously) so the router can call it unconditionally.
 */
export function streamResponses(
  model: SapAiCoreModel,
  context: TranscriptContext,
  options?: SimpleStreamOptions | StreamOptions,
): AssistantMessageEventStream {
  const deploymentId = model.responsesDeploymentId;
  try {
    if (!options?.apiKey) throw new Error("SAP AI Core: no credential resolved");
    if (!deploymentId) {
      throw new Error(`SAP AI Core: no foundation Responses deployment for '${model.id}'`);
    }
    const key = parseServiceKey(options.apiKey);
    const rg = (options as any)?.env?.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
    const client = new AiCoreClient(key);
    return streamResponsesWith(client, deploymentId, rg, model, context, options);
  } catch (err) {
    const stream = createAssistantMessageEventStream();
    const output = makeShell(model);
    output.stopReason = "error";
    output.errorMessage = err instanceof Error ? err.message : String(err);
    stream.push({ type: "error", reason: "error", error: output });
    stream.end(output);
    return stream;
  }
}
