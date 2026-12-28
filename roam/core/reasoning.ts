// Reasoning parameters.
//
// SAP AI Core orchestration exposes reasoning uniformly across families via
// `reasoning_effort: "low" | "medium" | "high"` — the service translates to
// each provider's underlying knob (Anthropic `thinking`, OpenAI reasoning,
// Gemini thinking). Verified live against gpt-5, claude-4.5-sonnet, and
// gemini-2.5-flash.
//
// Claude thinking mode further requires `max_tokens > thinking.budget_tokens`;
// we boost max_tokens to a reasoning-friendly floor when reasoning is on.

import type { ThinkingLevel } from "@earendil-works/pi-ai";

/** pi ThinkingLevel → orchestration reasoning_effort (or null if unsupported). */
export function toReasoningEffort(level: ThinkingLevel | undefined): "low" | "medium" | "high" | null {
  switch (level) {
    case "minimal":
      return "low";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    // SAP AI Core doesn't expose an effort level above `high`. Downgrade
    // xhigh/max to high so the pi UI can still request them without erroring.
    case "xhigh":
      return "high";
    case "max":
      return "high";
    default:
      return null;
  }
}

/** thinkingLevelMap for a reasoning-capable pi Model. Null means unsupported. */
export const REASONING_LEVEL_MAP: Record<ThinkingLevel, "low" | "medium" | "high" | null> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "high",
};

/**
 * When reasoning is active, ensure max_tokens is above the thinking budget
 * that Claude auto-picks. Empirical floor from live smoke: 16k works for
 * `high` on Claude 4.5 Sonnet with tiny prompts.
 */
export const REASONING_MAX_TOKENS_FLOOR = 16_384;

export interface ReasoningParams {
  reasoning_effort?: "low" | "medium" | "high";
  /** Suggested minimum max_tokens for this effort level. Callers merge. */
  suggestedMinMaxTokens?: number;
}

/**
 * Build the orchestration params to merge into `promptTemplating.model.params`
 * when the caller has requested reasoning. Returns an empty object when no
 * effort is set (i.e. reasoning is off).
 */
export function buildReasoningParams(level: ThinkingLevel | undefined): ReasoningParams {
  const effort = toReasoningEffort(level);
  if (!effort) return {};
  return {
    reasoning_effort: effort,
    suggestedMinMaxTokens: REASONING_MAX_TOKENS_FLOOR,
  };
}
