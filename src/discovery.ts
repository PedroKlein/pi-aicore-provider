// Model discovery + disk cache.
//
// Fetches orchestration-capable models from `GET /v2/lm/scenarios/foundation-models/models`,
// caches them at ${XDG_CACHE_HOME:-~/.cache}/pi-sap-ai-core/models-<rg>-<tenant>.json
// with atomic tmp+rename writes, and applies the "usable model" filter that
// drops retired versions and versions without orchestration capabilities.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { BtpServiceKey } from "./config.ts";
import { AiCoreClient } from "./http.ts";
import { log } from "./log.ts";

/**
 * Reduced version of `@sap-ai-sdk/ai-api`'s AiModelVersion — we only depend
 * on the fields we actually consume. Kept structural so a real response
 * assigns directly.
 */
export interface AiModelVersion {
  name: string;
  isLatest: boolean;
  deprecated: boolean;
  retirementDate?: string;
  contextLength?: number;
  inputTypes?: string[];
  capabilities?: string[];
  cost?: Record<string, string>[];
  suggestedReplacements?: string[];
  streamingSupported?: boolean;
  orchestrationCapabilities?: string[];
  metadata?: Record<string, string>[];
  [k: string]: unknown;
}

/** One entry in AiModelBaseData.allowedScenarios. */
export interface AllowedScenario {
  scenarioId: string;
  executableId: string;
  [k: string]: unknown;
}

/**
 * Map of SAP backend model name (as it appears in a deployment's
 * `details.resources.backend_details.model.name`, e.g. `gpt-5`, `gpt-5.5`,
 * `anthropic--claude-4-sonnet`) → RUNNING foundation-models deployment id.
 *
 * This is the routing table for the Responses API path: a model is only
 * reachable via `/v1/responses` if it has a dedicated foundation deployment.
 * Orchestration-only models never appear here. See docs/responses-api.md.
 */
export type DeploymentMap = Record<string, string>;

/** Reduced view of one `GET /v2/lm/deployments` resource. */
export interface DeploymentResource {
  id?: string;
  scenarioId?: string;
  status?: string;
  details?: {
    resources?: {
      backend_details?: { model?: { name?: string; version?: string } };
      backendDetails?: { model?: { name?: string; version?: string } };
    };
  };
  [k: string]: unknown;
}

/**
 * Build the model-name → deployment-id map from a raw deployments listing.
 * Keeps only `foundation-models` resources that are RUNNING and expose a
 * backend model name. First RUNNING deployment per model wins. An empty or
 * absent list yields an empty map (never throws) — orchestration remains the
 * fallback for every model.
 */
export function extractFoundationDeployments(
  resources: DeploymentResource[] | undefined,
): DeploymentMap {
  const map: DeploymentMap = {};
  for (const d of resources ?? []) {
    if (d.scenarioId !== "foundation-models") continue;
    if (!d.id) continue;
    // We query status=RUNNING, but filter defensively in case the caller
    // passes an unfiltered listing.
    if (d.status && d.status !== "RUNNING") continue;
    const backend =
      d.details?.resources?.backend_details ?? d.details?.resources?.backendDetails;
    const name = backend?.model?.name;
    if (!name) continue;
    if (!(name in map)) map[name] = d.id; // first RUNNING deployment wins
  }
  return map;
}

/** Reduced AiModelBaseData. */
export interface AiModelBaseData {
  model: string;
  executableId: string;
  description: string;
  versions: AiModelVersion[];
  displayName?: string;
  accessType?: string;
  provider?: string;
  /**
   * List of {scenarioId, executableId} pairs where this model is exposed.
   * Presence of `scenarioId === "orchestration"` is our signal that the
   * model can be used via the orchestration service.
   */
  allowedScenarios?: AllowedScenario[];
  [k: string]: unknown;
}

/** Versioned cache envelope — never write a bare array. */
export interface CachedModelList {
  savedAt: number;
  source: string;
  resourceGroup: string;
  models: AiModelBaseData[];
  /**
   * Foundation-models deployment routing table. Optional so caches written
   * before the Responses API work still load; callers treat `undefined` as an
   * empty map.
   */
  deployments?: DeploymentMap;
}

export const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** Where the pi-sap-ai-core cache lives by default. */
export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.length > 0
    ? env.XDG_CACHE_HOME
    : join(homedir(), ".cache");
  return join(base, "pi-sap-ai-core");
}

export function cachePath(resourceGroup: string, dir?: string, key?: BtpServiceKey): string {
  return join(dir ?? defaultCacheDir(), `models-${cacheName(resourceGroup, key)}.json`);
}

function cacheName(resourceGroup: string, key?: BtpServiceKey): string {
  const rg = sanitizeRg(resourceGroup);
  if (!key) return rg;
  const tenant = createHash("sha256")
    .update(`${key.url}\n${key.serviceurls.AI_API_URL}\n${key.clientid}`)
    .digest("hex")
    .slice(0, 16);
  return `${rg}-${tenant}`;
}

function sanitizeRg(rg: string): string {
  return rg.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}

// ---------- cache I/O -----------------------------------------------------

/** Load the on-disk cache. Returns undefined on missing/corrupt file. */
export function loadCache(
  resourceGroup: string,
  dir?: string,
  key?: BtpServiceKey,
): CachedModelList | undefined {
  const path = cachePath(resourceGroup, dir, key);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CachedModelList;
    if (
      !parsed ||
      typeof parsed.savedAt !== "number" ||
      !Array.isArray(parsed.models)
    ) {
      return undefined;
    }
    return parsed;
  } catch (err) {
    log(`cache load failed for ${resourceGroup}: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * Atomic write: tmp + rename. If the rename fails the previous cache is
 * intact. If the tmp write fails the tmp file is cleaned up best-effort.
 * Rejects with the underlying error; callers can swallow it (background
 * refresh) or surface it (initial miss).
 */
export function saveCache(
  resourceGroup: string,
  models: AiModelBaseData[],
  source: string,
  dir?: string,
  deployments: DeploymentMap = {},
  key?: BtpServiceKey,
): void {
  const cacheDir = dir ?? defaultCacheDir();
  mkdirSync(cacheDir, { recursive: true });
  const finalPath = cachePath(resourceGroup, dir, key);
  const tmpPath = join(
    cacheDir,
    `.models-${cacheName(resourceGroup, key)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  const payload: CachedModelList = {
    savedAt: Date.now(),
    source,
    resourceGroup,
    models,
    deployments,
  };
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    renameSync(tmpPath, finalPath);
  } catch (err) {
    // Best-effort cleanup of a stale tmp file. Never masks the original err.
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* swallow */
    }
    throw err;
  }
}

// ---------- filter --------------------------------------------------------

export interface FilterResult {
  usable: AiModelBaseData[];
  dropped: Array<{ model: string; reason: string }>;
  deprecatedButLive: string[];
}

/**
 * Drop models that don't expose an `orchestration` executable, drop retired
 * versions, keep deprecated-but-not-retired versions with a flag so we can
 * annotate the pi ProviderModelConfig later. Discovery uses
 * `scenario=foundation-models`, and each returned model advertises which
 * scenarios/executables it supports via `allowedScenarios`.
 */
export function filterUsableModels(
  models: AiModelBaseData[],
  now: number = Date.now(),
): FilterResult {
  const usable: AiModelBaseData[] = [];
  const dropped: Array<{ model: string; reason: string }> = [];
  const deprecatedButLive: string[] = [];

  for (const model of models) {
    const inOrchestration =
      Array.isArray(model.allowedScenarios) &&
      model.allowedScenarios.some((s) => s.scenarioId === "orchestration");
    if (!inOrchestration) {
      dropped.push({ model: model.model, reason: "not exposed via orchestration scenario" });
      continue;
    }
    const versions = Array.isArray(model.versions) ? model.versions : [];
    const alive = versions.filter((v) => {
      if (v.deprecated && v.retirementDate && Date.parse(v.retirementDate) < now) {
        return false;
      }
      return true;
    });
    if (alive.length === 0) {
      dropped.push({ model: model.model, reason: "all versions retired" });
      continue;
    }
    const anyDeprecated = alive.some((v) => v.deprecated);
    if (anyDeprecated) deprecatedButLive.push(model.model);
    usable.push({ ...model, versions: alive });
  }

  return { usable, dropped, deprecatedButLive };
}

// ---------- HTTP fetch ---------------------------------------------------

export type FetchOrchestrationModelsFn = (
  client: AiCoreClient,
  resourceGroup: string,
  signal?: AbortSignal,
) => Promise<AiModelBaseData[]>;

/**
 * Default implementation — plain HTTP GET to
 * `/v2/lm/scenarios/foundation-models/models` via `AiCoreClient`. Zero
 * SDK deps; OAuth token handled by the client's TokenProvider.
 */
export const defaultFetchOrchestrationModels: FetchOrchestrationModelsFn = async (
  client,
  resourceGroup,
  signal,
) => {
  interface ScenarioModelsResponse {
    resources?: AiModelBaseData[];
  }
  const result = await client.get<ScenarioModelsResponse>(
    "lm/scenarios/foundation-models/models",
    resourceGroup,
    { signal },
  );
  return result.resources ?? [];
};

export type FetchFoundationDeploymentsFn = (
  client: AiCoreClient,
  resourceGroup: string,
  signal?: AbortSignal,
) => Promise<DeploymentMap>;

/**
 * Default implementation — `GET /v2/lm/deployments?status=RUNNING` and reduce
 * to the foundation-models routing map. This is the second discovery fetch
 * that powers the Responses API path (docs/responses-api.md).
 */
export const defaultFetchFoundationDeployments: FetchFoundationDeploymentsFn = async (
  client,
  resourceGroup,
  signal,
) => {
  interface DeploymentsResponse {
    resources?: DeploymentResource[];
  }
  const result = await client.get<DeploymentsResponse>("lm/deployments", resourceGroup, {
    query: { status: "RUNNING", $top: "200" },
    signal,
  });
  return extractFoundationDeployments(result.resources);
};

// ---------- discoverModels -----------------------------------------------

export interface DiscoverOptions {
  /** Provide either a service key (client built for you) or a raw client (tests). */
  key?: BtpServiceKey;
  client?: AiCoreClient;
  resourceGroup: string;
  fetch?: FetchOrchestrationModelsFn;
  /** Foundation-models deployment fetcher. Injected in tests. */
  fetchDeployments?: FetchFoundationDeploymentsFn;
  cacheDir?: string;
  now?: () => number;
  ttlMs?: number;
  forceRefresh?: boolean; // PI_SAP_AICORE_REFRESH=1
}

export interface DiscoverResult {
  models: AiModelBaseData[];
  filter: FilterResult;
  /**
   * Foundation-models routing table (model name → deployment id). Empty when
   * no foundation deployments exist or the deployments fetch degraded.
   */
  deployments: DeploymentMap;
  /** Which branch produced these results. */
  source: "fresh-fetch" | "fresh-cache" | "stale-cache-refreshing" | "stale-cache-api-failed";
  /** Included when we fell back to a stale cache. */
  warning?: string;
  cacheAgeMs?: number;
}

/**
 * Five-branch cache logic:
 *
 *   1. forceRefresh || cache miss           → fetch synchronously, save
 *   2. cache present and fresh (<TTL)       → return cache, do nothing
 *   3. cache present but stale (>=TTL)      → return cache, refresh in bg
 *   4. cache miss + API fails               → throw with actionable message
 *   5. cache present + fetch fails (stale)  → return stale cache + warning
 */
export async function discoverModels(opts: DiscoverOptions): Promise<DiscoverResult> {
  const fetchFn = opts.fetch ?? defaultFetchOrchestrationModels;
  const fetchDeploymentsFn = opts.fetchDeployments ?? defaultFetchFoundationDeployments;
  const now = opts.now ?? (() => Date.now());
  const client = opts.client ?? (opts.key ? new AiCoreClient(opts.key) : undefined);
  if (!client) {
    throw new Error("discoverModels: pass either `key` or `client`");
  }
  const ttl = opts.ttlMs ?? CACHE_TTL_MS;
  const cached = loadCache(opts.resourceGroup, opts.cacheDir, client.key);
  const currentTime = now();

  // Deployments are additive: a failure here must never break model
  // discovery (orchestration stays the fallback), so degrade to an empty map.
  const fetchDeploymentsSafe = async (): Promise<DeploymentMap> => {
    try {
      return await fetchDeploymentsFn(client, opts.resourceGroup);
    } catch (err) {
      log(`discovery: foundation-deployments fetch failed: ${(err as Error).message}`);
      return {};
    }
  };

  const useCacheFresh =
    !opts.forceRefresh &&
    cached &&
    currentTime - cached.savedAt < ttl;

  if (useCacheFresh && cached) {
    return {
      models: cached.models,
      filter: filterUsableModels(cached.models, currentTime),
      deployments: cached.deployments ?? {},
      source: "fresh-cache",
      cacheAgeMs: currentTime - cached.savedAt,
    };
  }

  const useCacheStale =
    !opts.forceRefresh &&
    cached !== undefined; // stale cache present

  if (useCacheStale && cached) {
    // Background refresh — must never throw an unhandled rejection.
    void (async () => {
      try {
        const [models, deployments] = await Promise.all([
          fetchFn(client, opts.resourceGroup),
          fetchDeploymentsSafe(),
        ]);
        saveCache(opts.resourceGroup, models, "background-refresh", opts.cacheDir, deployments, client.key);
        log(
          `discovery: background refresh saved ${models.length} models, ${
            Object.keys(deployments).length
          } foundation deployments`,
        );
      } catch (err) {
        log(`discovery: background refresh failed: ${(err as Error).message}`);
      }
    })();
    return {
      models: cached.models,
      filter: filterUsableModels(cached.models, currentTime),
      deployments: cached.deployments ?? {},
      source: "stale-cache-refreshing",
      cacheAgeMs: currentTime - cached.savedAt,
    };
  }

  // Force-refresh OR cache miss → fetch synchronously.
  try {
    const [models, deployments] = await Promise.all([
      fetchFn(client, opts.resourceGroup),
      fetchDeploymentsSafe(),
    ]);
    saveCache(opts.resourceGroup, models, "fresh-fetch", opts.cacheDir, deployments, client.key);
    return {
      models,
      filter: filterUsableModels(models, currentTime),
      deployments,
      source: "fresh-fetch",
    };
  } catch (err) {
    if (cached) {
      // Force-refresh case: fall back to stale cache with warning.
      return {
        models: cached.models,
        filter: filterUsableModels(cached.models, currentTime),
        deployments: cached.deployments ?? {},
        source: "stale-cache-api-failed",
        cacheAgeMs: currentTime - cached.savedAt,
        warning: `discovery refresh failed (${(err as Error).message}); using cached models`,
      };
    }
    throw new Error(
      `SAP AI Core discovery failed for resource group '${opts.resourceGroup}': ${
        (err as Error).message
      }. ` +
        "Check your service key, or set PI_SAP_AICORE_RESOURCE_GROUP to a valid group. " +
        "See https://help.sap.com/docs/sap-ai-core/",
    );
  }
}

/**
 * Convenience — pull `PI_SAP_AICORE_REFRESH` out of env. Anywhere we need
 * an env-check for cache bypass should route through here so grep finds one
 * canonical read site.
 */
export function shouldForceRefresh(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.PI_SAP_AICORE_REFRESH;
  return v === "1" || v === "true" || v === "yes";
}

/** Test helper — swap the default temp dir. Not used in prod. */
export function tempDir(): string {
  return tmpdir();
}
