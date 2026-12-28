// Auth: pi's `apiKey.login` and `apiKey.resolve` for the sap-ai-core provider.
//
// login accepts either a raw BTP service-key JSON blob or a filesystem path
// to a .json file. It validates the key, then *proves* it works by calling
// SAP AI Core's ScenarioApi. On 401 it asks the user for a resource group
// and retries once. On malformed JSON it re-prompts up to 3 times.
//
// resolve delegates to config.ts's priority chain, with the stored credential
// (from pi's ~/.pi/agent/auth.json) as the first source.
//
// SDK imports are deferred to a dynamic import() so a broken SDK dep never
// takes down pi startup — extension activation just registers this ApiKeyAuth
// and returns synchronously.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ApiKeyAuth,
  ApiKeyCredential,
  AuthResult,
  ProviderAuthInteraction,
} from "@earendil-works/pi-ai";
import {
  type BtpServiceKey,
  parseServiceKey,
  redactSecret,
  resolveServiceKey,
} from "./config.ts";
import { AiCoreClient } from "./http.ts";
import { log } from "./log.ts";

/**
 * Outcome of "prove this service key works" against the tenant.
 *
 *   ok=true                    → key valid AND has orchestration in given RG
 *   ok=false, kind="auth"      → 401/403 — bad credentials, do not retry
 *   ok=false, kind="no-rg"     → RG missing or has no orchestration
 *                                (retryable by asking user for a different RG)
 *   ok=false, kind="other"     → network / server / unknown — surface message
 */
export interface ProveResult {
  ok: boolean;
  kind?: "auth" | "no-rg" | "other";
  message?: string;
  modelCount?: number;
}

export type ProveKeyFn = (
  key: BtpServiceKey,
  resourceGroup: string,
  signal?: AbortSignal,
) => Promise<ProveResult>;

/**
 * Default prover — raw HTTP GET to `/v2/lm/scenarios/foundation-models/models`
 * against the given resource group. Success proves the key is valid AND the
 * RG exists.
 */
export const defaultProveKey: ProveKeyFn = async (key, rg, signal) => {
  try {
    const client = new AiCoreClient(key);
    interface ScenarioModelsResponse {
      resources?: unknown[];
    }
    const result = await client.get<ScenarioModelsResponse>(
      "lm/scenarios/foundation-models/models",
      rg,
      { signal },
    );
    const count = result.resources?.length ?? 0;
    if (count === 0) {
      return {
        ok: false,
        kind: "no-rg",
        message: `resource group '${rg}' has no foundation-models scenario— pick another`,
      };
    }
    return { ok: true, modelCount: count };
  } catch (err) {
    const rawMsg = collectMessages(err as Error);
    const msg = redactSecret(rawMsg, key);
    if (/\b(401|403|unauthorized|invalid_client|invalid_grant|no auth tokens)\b/i.test(msg)) {
      return { ok: false, kind: "auth", message: msg };
    }
    if (/\b(404|not.?found|resource.group|scenario|no orchestration)\b/i.test(msg)) {
      return { ok: false, kind: "no-rg", message: msg };
    }
    return { ok: false, kind: "other", message: msg };
  }
};

/**
 * Walk `err.cause` chain and concatenate messages. The Cloud SDK wraps
 * failures in ErrorWithCause so the top-level `.message` is often generic
 * ("Request failed") while the real reason sits one or two causes deep.
 */
function collectMessages(err: Error): string {
  const parts: string[] = [];
  let cur: unknown = err;
  while (cur && typeof cur === "object") {
    const m = (cur as { message?: string }).message;
    if (m) parts.push(m);
    cur = (cur as { cause?: unknown }).cause;
  }
  return parts.join(" | ");
}

const MAX_INPUT_RETRIES = 3;

/**
 * Interpret user input as JSON or a filesystem path. Order:
 *   1. starts with `{` → parse as JSON
 *   2. exists on disk → read file, parse
 *   3. otherwise → try JSON one more time (surface the parse error to the user)
 * Supports `~/…` expansion.
 */
export function parsePastedKey(input: string): BtpServiceKey {
  const trimmed = input.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("empty input");
  if (trimmed.startsWith("{")) return parseServiceKey(trimmed);
  const expanded = trimmed.startsWith("~")
    ? join(homedir(), trimmed.slice(1).replace(/^\/+/, ""))
    : trimmed;
  if (existsSync(expanded)) {
    const raw = readFileSync(expanded, "utf8");
    return parseServiceKey(raw);
  }
  // Not a valid path — fall back to treating as JSON so parseServiceKey's
  // error message points at real problems (missing braces, bad escapes).
  return parseServiceKey(trimmed);
}

async function promptResourceGroup(
  interaction: ProviderAuthInteraction,
  message: string,
): Promise<string> {
  for (let attempt = 0; attempt < MAX_INPUT_RETRIES; attempt++) {
    const rg = (
      await interaction.prompt({
        type: "text",
        message,
        placeholder: "e.g. default",
      })
    ).trim();
    if (rg) return rg;
    interaction.notify({ type: "info", message: "AI-Resource-Group is required." });
  }
  throw new Error("SAP AI Core login requires an AI-Resource-Group");
}

async function proveAndPickResourceGroup(
  key: BtpServiceKey,
  interaction: ProviderAuthInteraction,
  proveKey: ProveKeyFn,
): Promise<{ rg: string; modelCount: number }> {
  let attemptRg = await promptResourceGroup(interaction, "SAP AI Core AI-Resource-Group:");
  for (let attempt = 0; attempt < 2; attempt++) {
    interaction.notify({
      type: "progress",
      message: `Validating with resource group '${attemptRg}'…`,
    });
    const result = await proveKey(key, attemptRg, interaction.signal);
    if (result.ok) {
      return { rg: attemptRg, modelCount: result.modelCount ?? 0 };
    }
    if (result.kind === "auth") {
      throw new Error(`SAP AI Core rejected the credential: ${result.message ?? "unauthorized"}`);
    }
    if (result.kind === "no-rg" && attempt === 0) {
      attemptRg = await promptResourceGroup(
        interaction,
        `No orchestration models found in resource group '${attemptRg}'. Enter a different AI-Resource-Group:`,
      );
      continue;
    }
    throw new Error(result.message ?? "SAP AI Core validation failed");
  }
  // Loop only exits via return or throw above.
  throw new Error("SAP AI Core validation failed after retry");
}

/**
 * Factory — pass a mock `proveKey` from tests. Default uses the real SDK.
 */
export function createSapAiCoreAuth(proveKey: ProveKeyFn = defaultProveKey): ApiKeyAuth {
  return {
    name: "SAP AI Core service key",

    async login(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential> {
      // Introductory message with a link to the BTP service-key docs.
      interaction.notify({
        type: "info",
        message:
          "Paste your SAP AI Core BTP service-key JSON or a path to a .json file.",
        links: [
          {
            url: "https://help.sap.com/docs/sap-ai-core/sap-ai-core-service-guide/create-service-key",
            label: "How to create a service key",
          },
        ],
      });

      let lastError: Error | undefined;
      for (let attempt = 0; attempt < MAX_INPUT_RETRIES; attempt++) {
        const input = await interaction.prompt({
          type: "secret",
          message:
            attempt === 0
              ? "SAP AI Core service key (JSON or file path):"
              : `Try again (${MAX_INPUT_RETRIES - attempt} attempt${
                  MAX_INPUT_RETRIES - attempt === 1 ? "" : "s"
                } left):`,
          placeholder: "{ \"clientid\": \"…\", \"clientsecret\": \"…\", … } or /path/to/key.json",
        });
        try {
          const key = parsePastedKey(input);
          const { rg, modelCount } = await proveAndPickResourceGroup(
            key,
            interaction,
            proveKey,
          );
          interaction.notify({
            type: "info",
            message: `SAP AI Core connected: ${modelCount} orchestration models in '${rg}'.`,
          });
          log(`login ok — rg=${rg}, models=${modelCount}`);
          return {
            type: "api_key",
            // Store the full JSON blob (preserves forward-compat extras like
            // credential-type, identityzone, appname).
            key: JSON.stringify(key),
            env: { PI_SAP_AICORE_RESOURCE_GROUP: rg },
          };
        } catch (err) {
          lastError = err as Error;
          const safe = redactSecret((err as Error).message, undefined);
          interaction.notify({ type: "info", message: `Login failed: ${safe}` });
          log(`login attempt ${attempt + 1} failed: ${safe}`);
          // auth failures throw out of proveAndPickResourceGroup and we
          // still consume a retry — that's fine, user may correct the JSON.
        }
      }
      throw lastError ?? new Error("SAP AI Core login failed");
    },

    async resolve({ credential, ctx, signal: _signal }): Promise<AuthResult | undefined> {
      // 1. Stored credential wins.
      if (credential && credential.type === "api_key" && credential.key) {
        try {
          const key = parseServiceKey(credential.key);
          const rg =
            credential.env?.PI_SAP_AICORE_RESOURCE_GROUP ??
            (await ctx.env("PI_SAP_AICORE_RESOURCE_GROUP")) ??
            "default";
          return {
            auth: { apiKey: JSON.stringify(key) },
            env: { PI_SAP_AICORE_RESOURCE_GROUP: rg },
            source: "SAP AI Core (stored credential)",
          };
        } catch (err) {
          log(`stored credential unparsable, falling through: ${(err as Error).message}`);
          // fall through to ambient sources
        }
      }

      const rg =
        (await ctx.env("PI_SAP_AICORE_RESOURCE_GROUP")) ?? "default";

      // 2. AICORE_SERVICE_KEY env.
      const envServiceKey = await ctx.env("AICORE_SERVICE_KEY");
      if (envServiceKey) {
        try {
          const key = parseServiceKey(envServiceKey);
          return {
            auth: { apiKey: JSON.stringify(key) },
            env: { PI_SAP_AICORE_RESOURCE_GROUP: rg },
            source: "SAP AI Core (env AICORE_SERVICE_KEY)",
          };
        } catch (err) {
          log(`AICORE_SERVICE_KEY unparsable: ${(err as Error).message}`);
        }
      }

      // 3. File — check via ctx.fileExists (which supports `~`) before touching disk.
      const filePath = await ctx.env("PI_SAP_AICORE_KEY_FILE");
      const candidates: string[] = [];
      if (filePath) {
        candidates.push(filePath);
      } else {
        const base = "~/.config/sap/ai-core";
        if (rg !== "default") candidates.push(`${base}/default.${rg}.json`);
        candidates.push(`${base}/default.json`);
      }
      for (const candidate of candidates) {
        if (await ctx.fileExists(candidate)) {
          try {
            const expanded = candidate.startsWith("~/")
              ? join(homedir(), candidate.slice(2))
              : candidate;
            const raw = readFileSync(expanded, "utf8");
            const key = parseServiceKey(raw);
            return {
              auth: { apiKey: JSON.stringify(key) },
              env: { PI_SAP_AICORE_RESOURCE_GROUP: rg },
              source: `SAP AI Core (file ${candidate})`,
            };
          } catch (err) {
            log(`file ${candidate} unparsable: ${(err as Error).message}`);
            continue;
          }
        }
      }

      // 4. Legacy 4-var env fallback.
      const legacyId = await ctx.env("AICORE_CLIENT_ID");
      const legacySecret = await ctx.env("AICORE_CLIENT_SECRET");
      const legacyAuth = await ctx.env("AICORE_AUTH_URL");
      const legacyBase = await ctx.env("AICORE_BASE_URL");
      if (legacyId && legacySecret && legacyAuth && legacyBase) {
        const key: BtpServiceKey = {
          clientid: legacyId,
          clientsecret: legacySecret,
          url: legacyAuth,
          serviceurls: { AI_API_URL: legacyBase },
        };
        return {
          auth: { apiKey: JSON.stringify(key) },
          env: { PI_SAP_AICORE_RESOURCE_GROUP: rg },
          source: "SAP AI Core (legacy 4-var env)",
        };
      }

      return undefined;
    },

    async check({ credential, ctx, signal }) {
      const r = await this.resolve!({ credential, ctx, signal });
      return r ? { source: r.source, type: "api_key" } : undefined;
    },
  };
}
