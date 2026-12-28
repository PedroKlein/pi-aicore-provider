import type { SimpleStreamOptions, StreamOptions, Usage } from "@earendil-works/pi-ai";
import { getProviderEnvValue } from "@earendil-works/pi-ai/utils/provider-env";
import { type SapAiCoreModel, sapModelName } from "./mapping.ts";
import type {
  CacheControl,
  CompletionRequestPayload,
  OrchestrationModuleConfig,
  OrchestrationTemplateMessage,
  OrchestrationTokenUsage,
} from "./orchestration.ts";

// Claude models older than 4.5 have no one-hour cache.
const WITHOUT_LONG_RETENTION = /claude-(3|4-)/;

function isClaude(model: SapAiCoreModel): boolean {
  return sapModelName(model).includes("claude");
}

function cacheControlFor(
  model: SapAiCoreModel,
  options?: SimpleStreamOptions | StreamOptions,
): CacheControl | undefined {
  if (!isClaude(model)) return undefined;
  const retention =
    options?.cacheRetention ?? getProviderEnvValue("PI_CACHE_RETENTION", options?.env);
  if (retention === "none") return undefined;
  return retention === "long" && !WITHOUT_LONG_RETENTION.test(sapModelName(model))
    ? { type: "ephemeral", ttl: "1h" }
    : { type: "ephemeral" };
}

function markText(
  message: OrchestrationTemplateMessage | undefined,
  cacheControl: CacheControl,
): boolean {
  if (typeof message?.content === "string" && message.content.trim().length > 0) {
    message.content = [{ type: "text", text: message.content }];
  }
  if (!Array.isArray(message?.content)) return false;
  const block = message.content
    .filter((item) => item.type === "text" && String(item.text).trim().length > 0)
    .at(-1);
  if (!block) return false;
  block.cache_control = cacheControl;
  return true;
}

/**
 * Claude caches a prompt only up to blocks marked with `cache_control`; other model families
 * cache on their own. Marks the system prompt, the last tool and the newest user or tool message,
 * and returns the marker used.
 */
export function markPromptCache(
  model: SapAiCoreModel,
  config: OrchestrationModuleConfig,
  request: CompletionRequestPayload,
  options?: SimpleStreamOptions | StreamOptions,
): CacheControl | undefined {
  const cacheControl = cacheControlFor(model, options);
  if (!cacheControl) return undefined;

  const messages = [...request.messagesHistory, ...request.messages];
  markText(messages.find((message) => message.role === "system"), cacheControl);
  const lastTool = config.promptTemplating.prompt.tools?.at(-1);
  if (lastTool) lastTool.cache_control = cacheControl;
  messages
    .filter((message) => message.role === "user" || message.role === "tool")
    .reverse()
    .some((message) => markText(message, cacheControl));
  return cacheControl;
}

/** Token counts of a completion. `prompt_tokens` leaves out cached tokens for Claude only. */
export function completionUsage(
  model: SapAiCoreModel,
  usage: OrchestrationTokenUsage,
  cacheControl: CacheControl | undefined,
): Omit<Usage, "cost"> {
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = usage.prompt_tokens_details?.cache_creation_tokens ?? 0;
  const prompt = usage.prompt_tokens ?? 0;
  const input = isClaude(model) ? prompt : Math.max(0, prompt - cacheRead);
  const output = usage.completion_tokens ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    // Streamed usage doesn't split writes by lifetime; every marker of a request shares one.
    ...(cacheControl?.ttl === "1h" ? { cacheWrite1h: cacheWrite } : {}),
    totalTokens: input + output + cacheRead + cacheWrite,
  };
}
