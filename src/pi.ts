// SAP AI Core provider extension for pi.
//
// Wiring:
//   - createProvider({ auth, models: [], fetchModels }) — pi resolves
//     credentials and calls fetchModels; we translate to pi models.
//   - Auth uses createSapAiCoreAuth with the default SDK-based prover.
//   - The shared stream router handles orchestration and Responses transports.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Credential,
  type Model,
  type RefreshModelsContext,
  createProvider,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSapAiCoreAuth } from "../roam/core/auth.ts";
import {
  type BtpServiceKey,
  parseServiceKey,
  resolveResourceGroup,
} from "../roam/core/config.ts";
import {
  discoverModels,
  filterUsableModels,
  shouldForceRefresh,
} from "../roam/core/discovery.ts";
import { maybeNormalizeOverflowMessage } from "../roam/core/errors.ts";
import { log } from "../roam/core/log.ts";
import { PROVIDER_ID, SAP_AI_CORE_API, toPiModels } from "../roam/core/mapping.ts";
import { sapAiCoreStreams } from "../roam/core/stream.ts";

/**
 * Turn a stored ApiKeyCredential (or the ambient env) into a
 * BtpServiceKey. Returns undefined when no source is configured.
 */
function loadServiceKeyFromContext(
  credential: Credential | undefined,
): { key: import("../roam/core/config.ts").BtpServiceKey; source: string } | undefined {
  if (credential?.type === "api_key" && credential.key) {
    try {
      return { key: parseServiceKey(credential.key), source: "credential" };
    } catch (err) {
      log(`stored credential unparsable: ${(err as Error).message}`);
    }
  }
  const envKey = process.env.AICORE_SERVICE_KEY;
  if (envKey) {
    try {
      return { key: parseServiceKey(envKey), source: "env" };
    } catch (err) {
      log(`AICORE_SERVICE_KEY unparsable: ${(err as Error).message}`);
    }
  }

  // File fallback: PI_SAP_AICORE_KEY_FILE override or ~/.config/sap/ai-core/default[.<rg>].json.
  const rgHint = process.env.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
  const explicit = process.env.PI_SAP_AICORE_KEY_FILE;
  const fileCandidates: string[] = [];
  if (explicit) fileCandidates.push(explicit);
  else {
    const dir = join(homedir(), ".config", "sap", "ai-core");
    if (rgHint !== "default") fileCandidates.push(join(dir, `default.${rgHint}.json`));
    fileCandidates.push(join(dir, "default.json"));
  }
  for (const path of fileCandidates) {
    if (existsSync(path)) {
      try {
        return { key: parseServiceKey(readFileSync(path, "utf8")), source: `file:${path}` };
      } catch (err) {
        log(`file ${path} unparsable: ${(err as Error).message}`);
      }
    }
  }
  const id = process.env.AICORE_CLIENT_ID;
  const secret = process.env.AICORE_CLIENT_SECRET;
  const authUrl = process.env.AICORE_AUTH_URL;
  const baseUrl = process.env.AICORE_BASE_URL;
  if (id && secret && authUrl && baseUrl) {
    return {
      key: {
        clientid: id,
        clientsecret: secret,
        url: authUrl,
        serviceurls: { AI_API_URL: baseUrl },
      },
      source: "legacy-env",
    };
  }
  return undefined;
}

async function fetchOrchestrationModels(
  ctx: RefreshModelsContext,
): Promise<readonly Model<typeof SAP_AI_CORE_API>[]> {
  if (!ctx.allowNetwork) {
    log("fetchModels: network disallowed, returning empty");
    return [];
  }
  const src = loadServiceKeyFromContext(ctx.credential);
  if (!src) {
    log("fetchModels: no service key configured");
    return [];
  }
  const rg =
    (ctx.credential?.type === "api_key"
      ? ctx.credential.env?.PI_SAP_AICORE_RESOURCE_GROUP
      : undefined) ?? resolveResourceGroup({});

  try {
    const discovery = await discoverModels({
      key: src.key,
      resourceGroup: rg,
      forceRefresh: shouldForceRefresh() || ctx.force === true,
    });
    if (discovery.warning) log(`discovery warning: ${discovery.warning}`);
    const filtered = filterUsableModels(discovery.models);
    const models = toPiModels(
      filtered.usable,
      src.key.serviceurls.AI_API_URL,
      discovery.deployments,
    );
    log(
      `fetchModels: ${models.length} models (source=${src.source}/${discovery.source}, dropped ${filtered.dropped.length}, rg=${rg})`,
    );
    return models;
  } catch (err) {
    // Never bubble out — return empty so pi keeps working.
    log(`fetchModels: soft-failure: ${(err as Error).message}`);
    return [];
  }
}

export default async function activate(pi: ExtensionAPI): Promise<void> {
  log("sap-aicore stub loaded");

  const auth = createSapAiCoreAuth();

  // Track what happened during activation-time discovery so session_start
  // can echo it to the user.
  interface ActivationSummary {
    modelCount: number;
    resourceGroup: string;
    source: string;
    discoverySource: string;
    cacheAgeMs?: number;
    warning?: string;
    deprecatedModels: string[];
  }
  let summary: ActivationSummary | undefined;

  // Try to bake models in during activation using ambient env/file sources so
  // `pi --list-models` shows them without needing a live session. If none of
  // the ambient sources have a service key, we register with an empty list
  // and pi will call fetchModels once a credential is resolved.
  let bakedModels: readonly Model<typeof SAP_AI_CORE_API>[] = [];
  const src = loadServiceKeyFromContext(undefined);
  if (src) {
    try {
      const rg = process.env.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
      const discovery = await discoverModels({
        key: src.key,
        resourceGroup: rg,
        forceRefresh: shouldForceRefresh(),
      });
      const filtered = filterUsableModels(discovery.models);
      bakedModels = toPiModels(
        filtered.usable,
        src.key.serviceurls.AI_API_URL,
        discovery.deployments,
      );
      // Map deprecated SAP-native names to pi ids (stripVendorPrefix), so a
      // session_start banner check against ctx.model?.id works.
      const deprecatedPiIds = filtered.deprecatedButLive.map((sap) => {
        const idx = sap.indexOf("--");
        return idx > 0 && idx < sap.length - 2 ? sap.slice(idx + 2) : sap;
      });
      log(
        `activation: ${bakedModels.length} models baked (source=${src.source}/${discovery.source}, rg=${rg})`,
      );
      summary = {
        modelCount: bakedModels.length,
        resourceGroup: rg,
        source: src.source,
        discoverySource: discovery.source,
        cacheAgeMs: discovery.cacheAgeMs,
        warning: discovery.warning,
        deprecatedModels: deprecatedPiIds,
      };
    } catch (err) {
      log(`activation: bake-time discovery failed: ${(err as Error).message}`);
    }
  } else {
    log("activation: no ambient service key — registering with empty model list");
  }

  const provider = createProvider({
    id: PROVIDER_ID,
    name: "SAP AI Core",
    auth: { apiKey: auth },
    models: bakedModels as any,
    fetchModels: fetchOrchestrationModels,
    api: sapAiCoreStreams as any,
  });

  pi.registerProvider(provider);
  log(`sap-aicore provider registered with ${bakedModels.length} baked models`);

  // Overflow normalization: rewrite our provider's overflow errors so pi's
  // auto-compact fires reliably. Scoped by provider === 'sap-ai-core' inside
  // maybeNormalizeOverflowMessage; other providers pass through untouched.
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    return maybeNormalizeOverflowMessage(event.message);
  });

  // Session-start banner — announce model count, RG, cache freshness, and
  // any deprecated models the active session might land on.
  pi.on("session_start", (_event, ctx) => {
    if (!summary) {
      ctx.ui.notify(
        "SAP AI Core: no credential configured yet — run /login sap-ai-core",
        "info",
      );
      return;
    }
    const parts: string[] = [];
    parts.push(`SAP AI Core: ${summary.modelCount} models`);
    parts.push(`RG: ${summary.resourceGroup}`);
    if (summary.cacheAgeMs !== undefined) {
      const hours = Math.round(summary.cacheAgeMs / 3600_000);
      parts.push(`cache ${hours}h old`);
    } else {
      parts.push(`(source: ${summary.discoverySource})`);
    }
    let banner = parts.join(", ") + ".";
    if (summary.warning) {
      banner += ` ⚠ ${summary.warning} — refresh with PI_SAP_AICORE_REFRESH=1.`;
    }
    ctx.ui.notify(banner, "info");

    // Deprecated-model warning fires only when the active model is in the
    // deprecated set. Best-effort: ctx.model may or may not be set at
    // session_start, so guard.
    const active = (ctx as any).model?.id as string | undefined;
    if (active && summary.deprecatedModels.includes(active)) {
      ctx.ui.notify(
        `⚠ sap-ai-core/${active} is deprecated — consider a supported alternative`,
        "warning",
      );
    }
  });
}
