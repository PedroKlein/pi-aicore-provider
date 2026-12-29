// Cost mapping.
//
// SAP AI Core's foundation-models response embeds cost as an array of
// small objects: `[{inputCost: "0.00223"}, {outputCost: "0.01087"}]`.
// Values are USD per 1K tokens.
//
// pi's `ModelCost` is USD per **million** tokens, so we multiply by 1000.
//
// The fallback table only fires when the API omits cost for a version.

import type { ModelCost } from "@earendil-works/pi-ai";
import type { AiModelVersion } from "./discovery.ts";
import { log } from "./log.ts";

export const ZERO_COST: ModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

type Rates = Pick<ModelCost, "input" | "output" | "cacheRead" | "cacheWrite">;

const RATE_BY_API_KEY: Record<string, keyof Rates> = {
  inputCost: "input",
  outputCost: "output",
  inputCacheReadCost: "cacheRead",
  inputCacheWriteCost: "cacheWrite",
};

// The API states a tier's limit only in prose: "Greater than 272k tokens per request".
function tierStart(description: string | undefined): number {
  const thousands = description?.match(/greater than (\d+)k tokens/i)?.[1];
  return thousands ? Number(thousands) * 1000 : 0;
}

/**
 * Parse the API's cost array. Returns undefined when no `inputCost` or
 * `outputCost` fields are found (some entries carry only tier metadata).
 */
export function parseApiCost(
  raw: AiModelVersion["cost"] | undefined,
): ModelCost | undefined {
  const byStart = new Map<number, Partial<Rates>>([[0, {}]]);
  for (const entry of raw ?? []) {
    const start = tierStart(entry.tierDescription);
    const rates = byStart.get(start) ?? {};
    byStart.set(start, rates);
    for (const [apiKey, rate] of Object.entries(RATE_BY_API_KEY)) {
      if (entry[apiKey] !== undefined) rates[rate] ??= parseNumber(entry[apiKey]) * 1000;
    }
  }
  const { 0: base, ...rest } = Object.fromEntries(byStart);
  if (base?.input === undefined && base?.output === undefined) return undefined;
  const cost: Rates = { ...ZERO_COST, ...base };
  const tiers = Object.entries(rest).map(([start, rates]) => ({
    ...cost,
    ...rates,
    inputTokensAbove: Number(start),
  }));
  return tiers.length > 0 ? { ...cost, tiers } : cost;
}

function parseNumber(v: string | number): number {
  if (typeof v === "number") return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Fallback cost table keyed by **SAP-native model name** (with the vendor
 * prefix, so `1M`-context Claude variants won't inherit prefix-stripped
 * prices). All values USD per million tokens.
 *
 * Priced from public rate cards at the time of writing. Not authoritative —
 * the API is the source of truth when it emits cost.
 */
export const COST_TABLE: Readonly<Record<string, ModelCost>> = Object.freeze({
  "anthropic--claude-3-haiku": { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.30 },
  "anthropic--claude-4-sonnet": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "anthropic--claude-4.5-haiku": { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  "anthropic--claude-4.5-sonnet": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "anthropic--claude-4.5-opus": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "anthropic--claude-4.6-opus": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "openai--gpt-4.1": { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
  "openai--gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  "openai--gpt-4o": { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 0 },
  "openai--gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  "openai--gpt-5": { input: 1.25, output: 10.0, cacheRead: 0.13, cacheWrite: 0 },
  "openai--gpt-5-mini": { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0 },
  "gcp--gemini-2.5-flash": { input: 0.30, output: 2.5, cacheRead: 0.075, cacheWrite: 1.0 },
  "gcp--gemini-2.5-pro": { input: 1.25, output: 10.0, cacheRead: 0.31, cacheWrite: 4.5 },
  "amazon--nova-lite": { input: 0.06, output: 0.24, cacheRead: 0, cacheWrite: 0 },
});

/**
 * Set of models we've already warned about (avoids log spam when a session
 * spins up many providers).
 */
const warnedModels = new Set<string>();

/**
 * Pick a cost for a model. API cost wins; table is a fallback; zeros +
 * warn-once when nothing is known.
 */
export function getCostFor(
  sapNativeName: string,
  apiCost: ModelCost | undefined,
): ModelCost {
  if (apiCost) return apiCost;
  const fromTable = COST_TABLE[sapNativeName];
  if (fromTable) return fromTable;
  if (!warnedModels.has(sapNativeName)) {
    warnedModels.add(sapNativeName);
    log(`no cost data for '${sapNativeName}' — usage will report zero`);
  }
  return ZERO_COST;
}

/** Test-only: reset the warned-models set between suites. */
export function _resetWarnedForTests(): void {
  warnedModels.clear();
}
