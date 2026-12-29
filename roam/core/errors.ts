// Error classification + overflow normalization.
//
// SAP AI Core routes to underlying providers, so overflow errors surface
// with the upstream vendor's message text (e.g. Anthropic's
// "prompt is too long: X tokens > Y maximum"). pi already detects most of
// those, but the message text can also come nested inside the AI Core
// wrapper ("400 - LLM Module: prompt is too long...") which some pi
// versions do not match. We normalize to `context_length_exceeded: <orig>`
// so pi's auto-compact path fires reliably.
//
// The normalizer is scoped by `message.provider === "sap-ai-core"` so it
// never rewrites another provider's errors.

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { PROVIDER_ID, type SapAiCoreModel, sapModelName } from "./mapping.ts";

export type ErrorKind = "overflow" | "auth" | "rate-limit" | "other";

export interface ClassifiedError {
  kind: ErrorKind;
  /** Human-readable message. Redacted of any client credentials by the caller. */
  message: string;
  status?: number;
}

/** Text patterns pointing at context-overflow errors, whatever the wrapper. */
const OVERFLOW_PATTERNS: RegExp[] = [
  /prompt is too long/i,
  /input token count exceeds/i,
  /exceeds the context window/i,
  /exceeds the model'?s? maximum context length/i,
  /maximum context length/i,
  /token limit/i,
  /request_too_large/i,
  /context_length_exceeded/i,
];

const AUTH_PATTERNS: RegExp[] = [
  /\bunauthorized\b/i,
  /invalid_client/i,
  /invalid_grant/i,
  /no auth tokens/i,
  /\b401\b/,
  /\b403\b/,
  /forbidden/i,
];

const RATE_LIMIT_PATTERNS: RegExp[] = [/rate.?limit/i, /\b429\b/, /too many requests/i];

/**
 * Classify a raw error message (with the full cause chain concatenated).
 * Callers should collect messages from `.cause` and pass the joined string.
 */
export function classifyError(text: string, status?: number): ClassifiedError {
  if (status === 429 || RATE_LIMIT_PATTERNS.some((p) => p.test(text))) {
    return { kind: "rate-limit", message: text, status };
  }
  if (status === 401 || status === 403 || AUTH_PATTERNS.some((p) => p.test(text))) {
    return { kind: "auth", message: text, status };
  }
  if (OVERFLOW_PATTERNS.some((p) => p.test(text))) {
    return { kind: "overflow", message: text, status };
  }
  return { kind: "other", message: text, status };
}

export function explainOrchestrationError(
  message: string,
  model: SapAiCoreModel,
  resourceGroup: string,
): string {
  if (!/model name .* is not supported/i.test(message)) return message;
  return `AI Core orchestration in resource group '${resourceGroup}' does not support model '${sapModelName(model)}'. Choose another model. ${message}`;
}

/**
 * `message_end` handler. Rewrites overflow errors from our provider so
 * `errorMessage` starts with `context_length_exceeded:` — the phrase pi's
 * `isContextOverflow` recognizes for auto-compact-and-retry.
 *
 * Returns `{ message }` when a rewrite is needed, undefined otherwise.
 * Idempotent: already-prefixed messages pass through untouched.
 */
export function maybeNormalizeOverflowMessage(
  message: AssistantMessage,
): { message: AssistantMessage } | undefined {
  if (message.role !== "assistant") return undefined;
  if (message.provider !== PROVIDER_ID) return undefined;
  if (message.stopReason !== "error") return undefined;
  const err = message.errorMessage ?? "";
  if (!err) return undefined;
  if (err.startsWith("context_length_exceeded:")) return undefined; // idempotent
  const classified = classifyError(err);
  if (classified.kind !== "overflow") return undefined;
  return {
    message: {
      ...message,
      errorMessage: `context_length_exceeded: ${err}`,
    },
  };
}
