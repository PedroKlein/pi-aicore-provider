// Config: turn a BTP service-key JSON blob (from a stored credential, env, file,
// or the legacy 4-var env fallback) into an in-memory config plus an SDK
// destination. Zero global mutation — we never write to process.env.
//
// Priority (assembled in resolveServiceKey):
//   1. credential (wired by auth.ts via a provider callback)
//   2. AICORE_SERVICE_KEY env
//   3. ~/.config/sap/ai-core/default[.<rg>].json (or $PI_SAP_AICORE_KEY_FILE)
//   4. legacy 4-var env: AICORE_CLIENT_ID / _CLIENT_SECRET / _AUTH_URL / _BASE_URL

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Canonical BTP service-key JSON shape produced by `cf create-service-key`.
 * We *require* the four fields below but preserve any extras (`appname`,
 * `credential-type`, `identityzone*`, etc.) so forward-compat SDK changes work.
 */
export interface BtpServiceKey {
  clientid: string;
  clientsecret: string;
  url: string; // XSUAA token endpoint (e.g. https://<tenant>.authentication.<region>.hana.ondemand.com)
  serviceurls: {
    AI_API_URL: string; // AI Core REST base (e.g. https://api.ai.prod.<region>.aws.ml.hana.ondemand.com)
    [key: string]: string;
  };
  // Extra fields (appname, credential-type, identityzone, identityzoneid, ...)
  // are preserved on the object but not part of the required contract.
  [key: string]: unknown;
}

/** Runtime config: a validated service key plus the resolved resource group. */
export interface ProviderConfig {
  serviceKey: BtpServiceKey;
  resourceGroup: string;
  /** Which source the key came from (for logging + banner). */
  source: ConfigSource;
}

export type ConfigSource = "credential" | "env" | "file" | "legacy-env";

/** Type guard + soft validator. Returns which required fields are missing. */
export function validateBtpServiceKey(x: unknown): {
  ok: boolean;
  missing: string[];
  key?: BtpServiceKey;
} {
  if (!x || typeof x !== "object") {
    return { ok: false, missing: ["<not-an-object>"] };
  }
  const obj = x as Record<string, unknown>;
  const missing: string[] = [];
  if (typeof obj.clientid !== "string" || !obj.clientid) missing.push("clientid");
  if (typeof obj.clientsecret !== "string" || !obj.clientsecret) missing.push("clientsecret");
  if (typeof obj.url !== "string" || !obj.url) missing.push("url");
  const su = obj.serviceurls;
  if (
    !su ||
    typeof su !== "object" ||
    typeof (su as Record<string, unknown>).AI_API_URL !== "string" ||
    !(su as Record<string, string>).AI_API_URL
  ) {
    missing.push("serviceurls.AI_API_URL");
  }
  if (missing.length > 0) return { ok: false, missing };
  return { ok: true, missing: [], key: obj as unknown as BtpServiceKey };
}

/** Boolean-only wrapper for AC: `isValidBtpServiceKey({...user JSON}) === true`. */
export function isValidBtpServiceKey(x: unknown): x is BtpServiceKey {
  return validateBtpServiceKey(x).ok;
}

/**
 * Parse a raw string as JSON, tolerating leading BOM/whitespace and trailing
 * whitespace. Throws with a redacted message on failure.
 */
export function parseServiceKey(raw: string): BtpServiceKey {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("empty service-key input");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`service-key is not valid JSON: ${(err as Error).message}`);
  }
  const v = validateBtpServiceKey(parsed);
  if (!v.ok) {
    throw new Error(`service-key missing required field(s): ${v.missing.join(", ")}`);
  }
  return v.key!;
}

/** Load a key from the `AICORE_SERVICE_KEY` env var. Returns undefined if unset. */
export function loadFromEnv(env: NodeJS.ProcessEnv = process.env): BtpServiceKey | undefined {
  const raw = env.AICORE_SERVICE_KEY;
  if (!raw) return undefined;
  return parseServiceKey(raw);
}

/**
 * Load a key from `~/.config/sap/ai-core/default[.<rg>].json`, or from
 * `$PI_SAP_AICORE_KEY_FILE` when that env var is set. Prefers the RG-specific
 * file when `rg` is provided.
 */
export function loadFromFile(
  rg?: string,
  env: NodeJS.ProcessEnv = process.env,
  configDir?: string,
): BtpServiceKey | undefined {
  const override = env.PI_SAP_AICORE_KEY_FILE;
  const candidates: string[] = [];
  if (override) {
    candidates.push(override);
  } else {
    const dir = configDir ?? join(homedir(), ".config", "sap", "ai-core");
    if (rg && rg !== "default") candidates.push(join(dir, `default.${rg}.json`));
    candidates.push(join(dir, "default.json"));
  }
  for (const path of candidates) {
    if (existsSync(path)) {
      const raw = readFileSync(path, "utf8");
      return parseServiceKey(raw);
    }
  }
  return undefined;
}

/**
 * Legacy 4-var env fallback matching the original pi-sap-ai-core provider:
 *   AICORE_CLIENT_ID / _CLIENT_SECRET / _AUTH_URL / _BASE_URL
 * Returns undefined unless *all* four are set.
 */
export function loadFromLegacyEnv(
  env: NodeJS.ProcessEnv = process.env,
): BtpServiceKey | undefined {
  const id = env.AICORE_CLIENT_ID;
  const secret = env.AICORE_CLIENT_SECRET;
  const authUrl = env.AICORE_AUTH_URL;
  const baseUrl = env.AICORE_BASE_URL;
  if (!id || !secret || !authUrl || !baseUrl) return undefined;
  return {
    clientid: id,
    clientsecret: secret,
    url: authUrl,
    serviceurls: { AI_API_URL: baseUrl },
  };
}

/**
 * Resolve a service key in priority order. `credentialProvider` is optional —
 * `auth.ts` supplies one that reads pi's stored credential; unit tests can
 * leave it out to exercise env/file/legacy paths.
 */
export interface ResolveOptions {
  credentialProvider?: () => BtpServiceKey | undefined | Promise<BtpServiceKey | undefined>;
  rg?: string;
  env?: NodeJS.ProcessEnv;
  /** Override the on-disk config dir. Tests use this for isolation. */
  configDir?: string;
}

export async function resolveServiceKey(
  opts: ResolveOptions = {},
): Promise<{ key: BtpServiceKey; source: ConfigSource } | undefined> {
  const env = opts.env ?? process.env;
  if (opts.credentialProvider) {
    const k = await opts.credentialProvider();
    if (k) return { key: k, source: "credential" };
  }
  const envKey = loadFromEnv(env);
  if (envKey) return { key: envKey, source: "env" };
  const fileKey = loadFromFile(opts.rg, env, opts.configDir);
  if (fileKey) return { key: fileKey, source: "file" };
  const legacyKey = loadFromLegacyEnv(env);
  if (legacyKey) return { key: legacyKey, source: "legacy-env" };
  return undefined;
}

/**
 * Resource-group resolution. Priority:
 *   1. explicit override arg (used by auth flow when user picks one)
 *   2. PI_SAP_AICORE_RESOURCE_GROUP env
 *   3. filename suffix (default.<rg>.json → <rg>) if `fromFilename` is passed
 *   4. "default"
 */
export function resolveResourceGroup(
  opts: { override?: string; fromFilename?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  if (opts.override) return opts.override;
  const env = opts.env ?? process.env;
  if (env.PI_SAP_AICORE_RESOURCE_GROUP) return env.PI_SAP_AICORE_RESOURCE_GROUP;
  if (opts.fromFilename) {
    const m = opts.fromFilename.match(/default\.([^./]+)\.json$/);
    if (m) return m[1]!;
  }
  return "default";
}

/**
 * Redact clientsecret from a string before logging. Best-effort — for cases
 * where an SDK error message might contain the secret.
 */
export function redactSecret(input: string, key?: BtpServiceKey): string {
  if (!key || !key.clientsecret) return input;
  const secret = key.clientsecret;
  if (secret.length < 4) return input; // don't redact tiny fake secrets in tests
  return input.split(secret).join("<redacted>");
}

// ------------------------------------------------------------------------
// PI_SAP_AICORE_* env var registry — every read should go through here so
// grep in roam/core/ finds one canonical site.

/** All PI_SAP_AICORE_* env vars this provider consults. */
export const PI_ENV_VARS = Object.freeze([
  "PI_SAP_AICORE_DEBUG_LOG",
  "PI_SAP_AICORE_RESOURCE_GROUP",
  "PI_SAP_AICORE_KEY_FILE",
  "PI_SAP_AICORE_REFRESH",
  "PI_SAP_AICORE_PASTE_ONLY",
] as const);

export function readPiEnv(name: (typeof PI_ENV_VARS)[number], env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[name];
}
