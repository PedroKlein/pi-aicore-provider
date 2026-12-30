// AiModelBaseData → pi ProviderModelConfig mapping.
//
// Full polish over the M1.5 minimum:
//   - Vendor-prefix stripping with collision detection (two vendors sharing
//     a short id both keep the SAP-native name so `/model` can disambiguate).
//   - Version pick: prefer isLatest && !deprecated → isLatest → first.
//   - Deprecation annotation: name gains " (deprecated)"; description gets
//     "Replaced by: <suggestions>" appended.
//   - Cost from `parseApiCost(version.cost)`, then COST_TABLE fallback,
//     else zeros + warn-once.
//   - Reasoning capability from `capabilities` OR `orchestrationCapabilities`.
//   - Routing data lives on each model because Pi persists models and may
//     restore them without calling discovery.

import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { getCostFor, parseApiCost } from "./costs.ts";
import type { AiModelBaseData, AiModelVersion, DeploymentMap } from "./discovery.ts";
import { REASONING_LEVEL_MAP } from "./reasoning.ts";

/** Custom API identifier for the sap-ai-core streaming path. */
export const SAP_AI_CORE_API = "sap-ai-core";
/** Provider id. */
export const PROVIDER_ID = "sap-ai-core";

export type SapAiCoreModel = Model<typeof SAP_AI_CORE_API> & {
  sapModelName?: string;
  responsesDeploymentId?: string;
};

// ---------- version pick + reasoning --------------------------------------

/** isLatest && !deprecated → isLatest → first. */
export function pickVersion(versions: AiModelVersion[]): AiModelVersion {
  const latestLive = versions.find((v) => v.isLatest && !v.deprecated);
  if (latestLive) return latestLive;
  const latest = versions.find((v) => v.isLatest);
  if (latest) return latest;
  return versions[0]!;
}

const REASONING_KEYWORDS = new Set([
  "reasoning",
  "thinking",
  "extended-thinking",
  "chain-of-thought",
]);

/** Reasoning detection from either capabilities bag. */
export function hasReasoning(version: AiModelVersion): boolean {
  for (const cap of version.capabilities ?? []) {
    if (REASONING_KEYWORDS.has(cap)) return true;
  }
  for (const cap of version.orchestrationCapabilities ?? []) {
    if (REASONING_KEYWORDS.has(cap)) return true;
  }
  return false;
}

// ---------- inputs, tokens, name ------------------------------------------

export function toPiInputTypes(version: AiModelVersion): ("text" | "image")[] {
  const set = new Set(version.inputTypes ?? []);
  const out: ("text" | "image")[] = ["text"];
  if (set.has("image") || set.has("vision")) out.push("image");
  return out;
}

/** Best-effort max output tokens: 1/4 of context, floor 1K, cap 16K. */
export function defaultMaxTokens(contextWindow: number): number {
  return Math.min(16_384, Math.max(1024, Math.floor(contextWindow / 4)));
}

/** Strip a vendor `foo--` prefix from an SAP-native model name. */
export function stripVendorPrefix(sapName: string): string {
  const idx = sapName.indexOf("--");
  if (idx <= 0 || idx >= sapName.length - 2) return sapName;
  return sapName.slice(idx + 2);
}

/**
 * OpenAI family detection. OpenAI reasoning models are the only ones that
 * cannot do thinking+tools through orchestration and must route to the
 * Responses API (see docs/responses-api.md). Claude/Gemini reasoning stays
 * on orchestration.
 */
export function isOpenAIFamily(base: AiModelBaseData, shortId: string): boolean {
  if ((base.provider ?? "").toLowerCase().includes("openai")) return true;
  const s = shortId.toLowerCase();
  return s.startsWith("gpt") || /^o[1-9]/.test(s);
}

/**
 * Resolve a foundation-models deployment id for a model, tolerating the two
 * naming forms seen in the wild: the deployment backend name matches either
 * the SAP-native catalog name (`anthropic--claude-4-sonnet`) or the stripped
 * short id (`gpt-5`). Case-insensitive fallback for safety.
 */
export function lookupDeployment(
  deployments: DeploymentMap,
  sapName: string,
  shortId: string,
): string | undefined {
  return (
    deployments[sapName] ??
    deployments[shortId] ??
    deployments[sapName.toLowerCase()] ??
    deployments[shortId.toLowerCase()]
  );
}

// AI Core answers 400 "Subpath 'responses' is not allowed" for these, deployment or not. Orchestration takes their
// tools and reasoning effort together.
const REFUSED_BY_RESPONSES = new Set(["gpt-5-mini", "gpt-5-nano"]);

// ---------- pi Model config -----------------------------------------------

/**
 * Package one AiModelBaseData into a pi Model. Returns undefined when the
 * model has no versions (caller should have filtered first).
 *
 * Note: the returned `id` here is the *natural* short id (prefix stripped or
 * SAP-native). Collision resolution happens at the plural `toPiModels` level
 * so we can see the whole set.
 */
function toPiModelIntrinsic(base: AiModelBaseData, baseUrl = "", deployments: DeploymentMap = {}): {
  shortId: string;
  model: SapAiCoreModel;
} | undefined {
  if (!base.versions || base.versions.length === 0) return undefined;
  const version = pickVersion(base.versions);
  const shortId = stripVendorPrefix(base.model);
  const contextWindow = version.contextLength ?? 128_000;
  const deprecated = version.deprecated === true;

  let name = base.displayName ?? shortId;
  let description = base.description ?? "";
  if (deprecated) {
    name = `${name} (deprecated)`;
    if (version.suggestedReplacements && version.suggestedReplacements.length > 0) {
      description = `${description}\n\nReplaced by: ${version.suggestedReplacements.join(", ")}`.trim();
    }
  }

  const cost = getCostFor(base.model, parseApiCost(version.cost));
  const reasoningCapable = hasReasoning(version);

  const usesResponses = isOpenAIFamily(base, shortId) && !REFUSED_BY_RESPONSES.has(shortId);
  // AI Core rejects the Responses subpath for non-reasoning OpenAI models.
  const responsesDeploymentId =
    usesResponses && reasoningCapable ? lookupDeployment(deployments, base.model, shortId) : undefined;
  const reasoning = usesResponses ? Boolean(responsesDeploymentId) : reasoningCapable;

  const model: SapAiCoreModel = {
    id: shortId,
    name,
    api: SAP_AI_CORE_API as any,
    provider: PROVIDER_ID,
    // The sap-ai-core transport resolves per-deployment URLs internally, so
    // baseUrl is not used for routing. We still surface the tenant AI Core
    // base URL so pi treats these as valid custom models (pi rejects custom
    // models with an empty baseUrl) and so other providers (e.g. pi-gateway)
    // can re-expose them.
    baseUrl,
    reasoning,
    // The catalog lists images for Nova, but orchestration answers them with a 500.
    input: base.model.startsWith("amazon--nova") ? ["text"] : toPiInputTypes(version),
    cost,
    contextWindow,
    maxTokens: defaultMaxTokens(contextWindow),
    ...(reasoning ? { thinkingLevelMap: REASONING_LEVEL_MAP as ThinkingLevelMap } : {}),
    sapModelName: base.model,
    ...(responsesDeploymentId ? { responsesDeploymentId } : {}),
  };
  return { shortId, model };
}

/**
 * Map the whole filtered catalog to pi Models. When two SAP-native names
 * collapse to the same short id (e.g. `anthropic--claude-4.5-opus` and
 * `azure-openai--claude-4.5-opus`) both entries keep the SAP-native name so
 * `/model` shows both and the user can disambiguate.
 */
export function toPiModels(
  bases: AiModelBaseData[],
  baseUrl = "",
  deployments: DeploymentMap = {},
): SapAiCoreModel[] {
  const intrinsics = bases
    .map((base) => toPiModelIntrinsic(base, baseUrl, deployments))
    .filter((it) => it !== undefined);
  const counts = new Map<string, number>();
  for (const it of intrinsics) counts.set(it.shortId, (counts.get(it.shortId) ?? 0) + 1);
  return intrinsics.map((it) =>
    (counts.get(it.shortId) ?? 0) > 1 ? { ...it.model, id: it.model.sapModelName! } : it.model,
  );
}

export function sapModelName(model: SapAiCoreModel): string {
  return model.sapModelName ?? model.id;
}
