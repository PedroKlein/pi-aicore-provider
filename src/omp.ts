// SAP AI Core provider — oh-my-pi (omp) entry point.
//
// omp forked pi-mono before the native `createProvider` API, so it uses a
// simpler `pi.registerProvider(name, config)` shape with `streamSimple`,
// `apiKey` (env var name or literal), and `fetchDynamicModels`.
//
// This file is the thin adapter. The heavy lifting (config parsing, SDK
// destination, model discovery, mapping, streaming) is all shared with the
// pi entry point in ./pi.ts.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  type BtpServiceKey,
  parseServiceKey,
} from "../roam/core/config.ts";
import {
  discoverModels,
  filterUsableModels,
  shouldForceRefresh,
} from "../roam/core/discovery.ts";
import { log } from "../roam/core/log.ts";
import { PROVIDER_ID, SAP_AI_CORE_API, toPiModels } from "../roam/core/mapping.ts";
import { sapAiCoreStreams } from "../roam/core/stream.ts";

const GATEWAY_REGISTER_TRANSPORT_EVENT = "pi-gateway:register-transport";
const GATEWAY_REQUEST_TRANSPORTS_EVENT = "pi-gateway:request-transports";

/**
 * Ambient service-key lookup for omp. omp has no first-class credential
 * store, so we read from env or the file at activation time.
 */
function loadAmbientServiceKey(): { key: BtpServiceKey; source: string } | undefined {
  const envKey = process.env.AICORE_SERVICE_KEY;
  if (envKey) {
    try {
      return { key: parseServiceKey(envKey), source: "env AICORE_SERVICE_KEY" };
    } catch (err) {
      log(`omp: AICORE_SERVICE_KEY unparsable: ${(err as Error).message}`);
    }
  }
  const rg = process.env.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
  const explicit = process.env.PI_SAP_AICORE_KEY_FILE;
  const candidates: string[] = [];
  if (explicit) {
    candidates.push(explicit);
  } else {
    const dir = join(homedir(), ".config", "sap", "ai-core");
    if (rg !== "default") candidates.push(join(dir, `default.${rg}.json`));
    candidates.push(join(dir, "default.json"));
  }
  for (const path of candidates) {
    if (existsSync(path)) {
      try {
        return {
          key: parseServiceKey(readFileSync(path, "utf8")),
          source: `file ${path}`,
        };
      } catch (err) {
        log(`omp: ${path} unparsable: ${(err as Error).message}`);
      }
    }
  }
  return undefined;
}

export default async function activate(pi: ExtensionAPI): Promise<void> {
  log("sap-aicore (omp) stub loaded");

  const src = loadAmbientServiceKey();
  if (!src) {
    log(
      "sap-aicore (omp): no service key found — set AICORE_SERVICE_KEY or create ~/.config/sap/ai-core/default.json",
    );
    console.warn(
      "[sap-aicore] no service key found. Set AICORE_SERVICE_KEY or create " +
        "~/.config/sap/ai-core/default.json to register the provider.",
    );
    return;
  }

  const rg = process.env.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
  let models: readonly unknown[] = [];

  try {
    const discovery = await discoverModels({
      key: src.key,
      resourceGroup: rg,
      forceRefresh: shouldForceRefresh(),
    });
    const filtered = filterUsableModels(discovery.models);
    // Pass the foundation-deployment map so OpenAI reasoning models advertise
    // thinking and the shared router (stream.ts chooseRoute) can pick the
    // /v1/responses path. Without it, thinking+tools turns fall through to
    // orchestration and SAP rejects them (400: "use /v1/responses instead").
    models = toPiModels(filtered.usable, src.key.serviceurls.AI_API_URL, discovery.deployments);
    log(
      `omp activation: ${models.length} models baked (source=${src.source}/${discovery.source}, rg=${rg})`,
    );
  } catch (err) {
    log(`omp activation: discovery failed: ${(err as Error).message}`);
    console.warn(`[sap-aicore] discovery failed: ${(err as Error).message}`);
    return;
  }

  // The full JSON blob is what our streamSimple parses. Passing it verbatim
  // in the `apiKey` field lets omp's request-time resolver forward it to
  // streamSimple as options.apiKey.
  pi.registerProvider(PROVIDER_ID, {
    name: "SAP AI Core",
    baseUrl: src.key.serviceurls.AI_API_URL,
    apiKey: JSON.stringify(src.key),
    api: SAP_AI_CORE_API as any,
    streamSimple: sapAiCoreStreams.streamSimple as any,
    models: models as any,
  } as any);

  const announceGatewayTransport = (): void => {
    pi.events.emit(GATEWAY_REGISTER_TRANSPORT_EVENT, {
      api: SAP_AI_CORE_API,
      stream: sapAiCoreStreams.stream,
      streamSimple: sapAiCoreStreams.streamSimple,
    });
  };
  pi.events.on(GATEWAY_REQUEST_TRANSPORTS_EVENT, announceGatewayTransport);
  announceGatewayTransport();

  log(`sap-aicore (omp) provider registered with ${models.length} models`);
}
