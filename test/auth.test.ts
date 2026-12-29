// Tests for roam/core/auth.ts using node:test. `proveKey` is injected so we don't
// need msw (that lands in M4.2). Real SDK calls are covered by M2.5 smoke.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AuthContext,
  AuthEvent,
  AuthPrompt,
  ProviderAuthInteraction,
} from "@earendil-works/pi-ai";
import {
  createSapAiCoreAuth,
  parsePastedKey,
  type ProveKeyFn,
  type ProveResult,
} from "../roam/core/auth.ts";
import type { BtpServiceKey } from "../roam/core/config.ts";

/** Exact BTP service-key blob from the plan. */
const USER_KEY_BLOB = {
  appname: "example-app!b1|aicore!b1",
  clientid: "sb-example-app!b1|aicore!b1",
  clientsecret: "super-secret-not-real",
  "credential-type": "binding-secret",
  identityzone: "example-tenant",
  identityzoneid: "example-zone-id",
  serviceurls: {
    AI_API_URL: "https://api.ai.example.invalid",
  },
  url: "https://example-tenant.authentication.example.invalid",
} as const;

// ---------- Test doubles ---------------------------------------------------

/**
 * Scripted interaction: consumes prompts from a fixed list of responses.
 * Each prompt call yields the next scripted response. `notify` accumulates
 * events for post-hoc assertions.
 */
function makeInteraction(responses: string[]): {
  interaction: ProviderAuthInteraction;
  events: AuthEvent[];
  prompts: AuthPrompt[];
} {
  const events: AuthEvent[] = [];
  const prompts: AuthPrompt[] = [];
  const controller = new AbortController();
  let i = 0;
  return {
    events,
    prompts,
    interaction: {
      signal: controller.signal,
      async prompt(p) {
        prompts.push(p);
        const r = responses[i++];
        if (r === undefined) throw new Error(`ran out of scripted responses at prompt #${i}`);
        return r;
      },
      notify(e) {
        events.push(e);
      },
    },
  };
}

/** Scripted prover: each call consumes the next scripted result. */
function scriptedProver(results: ProveResult[]): ProveKeyFn & { calls: Array<{ rg: string }> } {
  const calls: Array<{ rg: string }> = [];
  let i = 0;
  const fn: ProveKeyFn = async (_key, rg) => {
    calls.push({ rg });
    const r = results[i++];
    if (!r) throw new Error(`prover ran out of results at call #${i}`);
    return r;
  };
  return Object.assign(fn, { calls });
}

/** Minimal AuthContext for resolve() tests. */
function ctxWithEnv(env: Record<string, string | undefined>): AuthContext {
  return {
    async env(name) {
      return env[name];
    },
    async fileExists() {
      return false;
    },
  };
}

// ---------- parsePastedKey -------------------------------------------------

describe("parsePastedKey", () => {
  it("parses the user's exact JSON blob verbatim", () => {
    const key = parsePastedKey(JSON.stringify(USER_KEY_BLOB));
    assert.equal(key.clientid, USER_KEY_BLOB.clientid);
    // Forward-compat extras preserved
    assert.equal((key as any).identityzone, "example-tenant");
    assert.equal((key as any)["credential-type"], "binding-secret");
  });

  it("tolerates BOM + surrounding whitespace", () => {
    const raw = "\uFEFF\n   " + JSON.stringify(USER_KEY_BLOB) + "\n";
    assert.equal(parsePastedKey(raw).clientid, USER_KEY_BLOB.clientid);
  });

  it("reads from a filesystem path", () => {
    const dir = mkdtempSync(join(tmpdir(), "aicore-auth-"));
    const p = join(dir, "key.json");
    writeFileSync(p, JSON.stringify(USER_KEY_BLOB), "utf8");
    const key = parsePastedKey(p);
    assert.equal(key.clientid, USER_KEY_BLOB.clientid);
    rmSync(dir, { recursive: true, force: true });
  });

  it("throws with a redacted message on malformed JSON", () => {
    assert.throws(() => parsePastedKey("{ not json"), /not valid JSON/);
  });

  it("throws with missing-field names when JSON is valid but incomplete", () => {
    assert.throws(
      () => parsePastedKey(JSON.stringify({ clientid: "a" })),
      /missing required field/,
    );
  });

  it("throws on empty input", () => {
    assert.throws(() => parsePastedKey("   "), /empty/);
  });
});

// ---------- login flow -----------------------------------------------------

describe("apiKey.login — happy path", () => {
  it("returns a credential preserving the user's exact JSON blob", async () => {
    const prover = scriptedProver([{ ok: true, modelCount: 42 }]);
    const auth = createSapAiCoreAuth(prover);
    const { interaction, events, prompts } = makeInteraction([
      JSON.stringify(USER_KEY_BLOB),
      " team-alpha ",
    ]);
    const cred = await auth.login!(interaction);
    assert.equal(cred.type, "api_key");
    // Full blob preserved (including extras).
    const parsed = JSON.parse(cred.key!);
    assert.equal(parsed.clientid, USER_KEY_BLOB.clientid);
    assert.equal(parsed["credential-type"], "binding-secret");
    assert.equal(parsed.identityzone, "example-tenant");
    assert.equal(cred.env?.PI_SAP_AICORE_RESOURCE_GROUP, "team-alpha");
    assert.deepEqual(prover.calls.map((c) => c.rg), ["team-alpha"]);
    assert.equal(prompts[1]!.type, "text");
    // Success notification is shown.
    assert.ok(
      events.some((e) => e.type === "info" && /42 orchestration models/.test((e as any).message)),
      "expected success notification with model count",
    );
  });

  it("accepts a filesystem path input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aicore-auth-path-"));
    const p = join(dir, "svckey.json");
    writeFileSync(p, JSON.stringify(USER_KEY_BLOB), "utf8");
    try {
      const auth = createSapAiCoreAuth(scriptedProver([{ ok: true, modelCount: 3 }]));
      const { interaction } = makeInteraction([p, "team-alpha"]);
      const cred = await auth.login!(interaction);
      assert.equal(JSON.parse(cred.key!).clientid, USER_KEY_BLOB.clientid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("apiKey.login — malformed retries", () => {
  it("re-prompts on bad JSON up to 3 attempts and then throws", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const { interaction, prompts } = makeInteraction(["{ not json", "still bad", "worse"]);
    await assert.rejects(auth.login!(interaction), /not valid JSON|missing required field/);
    assert.equal(prompts.length, 3, "user should be prompted 3 times before giving up");
  });

  it("recovers after 2 bad tries then a good one", async () => {
    const prover = scriptedProver([{ ok: true, modelCount: 1 }]);
    const auth = createSapAiCoreAuth(prover);
    const { interaction, prompts } = makeInteraction([
      "{ nope",
      "still bad",
      JSON.stringify(USER_KEY_BLOB),
      "team-alpha",
    ]);
    const cred = await auth.login!(interaction);
    assert.equal(cred.type, "api_key");
    assert.equal(prompts.length, 4);
    assert.equal(prover.calls.length, 1);
  });
});

describe("apiKey.login — resource group", () => {
  it("requires a non-empty resource group before validating the key", async () => {
    const prover = scriptedProver([{ ok: true, modelCount: 12 }]);
    const auth = createSapAiCoreAuth(prover);
    const { interaction, prompts } = makeInteraction([
      JSON.stringify(USER_KEY_BLOB),
      "   ",
      "team-alpha",
    ]);
    const cred = await auth.login!(interaction);
    assert.equal(cred.env?.PI_SAP_AICORE_RESOURCE_GROUP, "team-alpha");
    assert.deepEqual(prover.calls.map((c) => c.rg), ["team-alpha"]);
    assert.deepEqual(prompts.map((p) => p.type), ["secret", "text", "text"]);
  });

  it("asks for another resource group when the entered one has no models", async () => {
    const prover = scriptedProver([
      { ok: false, kind: "no-rg", message: "no orchestration in team-alpha" },
      { ok: true, modelCount: 12 },
    ]);
    const auth = createSapAiCoreAuth(prover);
    const { interaction } = makeInteraction([
      JSON.stringify(USER_KEY_BLOB),
      "team-alpha",
      "team-beta",
    ]);
    const cred = await auth.login!(interaction);
    assert.equal(cred.env?.PI_SAP_AICORE_RESOURCE_GROUP, "team-beta");
    assert.deepEqual(prover.calls.map((c) => c.rg), ["team-alpha", "team-beta"]);
  });

  it("throws after 3 attempts on repeated auth failures, and prompts each time", async () => {
    const prover = scriptedProver([
      { ok: false, kind: "auth", message: "401 unauthorized" },
      { ok: false, kind: "auth", message: "401 unauthorized" },
      { ok: false, kind: "auth", message: "401 unauthorized" },
    ]);
    const auth = createSapAiCoreAuth(prover);
    const { interaction, prompts } = makeInteraction([
      JSON.stringify(USER_KEY_BLOB),
      "team-alpha",
      JSON.stringify(USER_KEY_BLOB),
      "team-alpha",
      JSON.stringify(USER_KEY_BLOB),
      "team-alpha",
    ]);
    await assert.rejects(auth.login!(interaction), /rejected the credential|unauthorized/i);
    assert.deepEqual(prompts.map((p) => p.type), ["secret", "text", "secret", "text", "secret", "text"]);
    assert.equal(prover.calls.length, 3);
  });
});

// ---------- resolve --------------------------------------------------------

describe("apiKey.resolve — priority chain", () => {
  it("returns the stored credential when present", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const r = await auth.resolve({
      credential: {
        type: "api_key",
        key: JSON.stringify(USER_KEY_BLOB),
        env: { PI_SAP_AICORE_RESOURCE_GROUP: "team-a" },
      },
      ctx: ctxWithEnv({}),
      signal: new AbortController().signal,
    });
    assert.ok(r);
    assert.equal(r!.env?.PI_SAP_AICORE_RESOURCE_GROUP, "team-a");
    assert.match(r!.source ?? "", /stored credential/);
    // apiKey is the JSON blob (streamSimple parses it back)
    assert.equal(JSON.parse(r!.auth.apiKey!).clientid, USER_KEY_BLOB.clientid);
  });

  it("falls back to AICORE_SERVICE_KEY env when no credential is stored", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const r = await auth.resolve({
      credential: undefined,
      ctx: ctxWithEnv({ AICORE_SERVICE_KEY: JSON.stringify(USER_KEY_BLOB) }),
      signal: new AbortController().signal,
    });
    assert.ok(r);
    assert.match(r!.source ?? "", /env/);
  });

  it("falls back to legacy 4-var env", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const r = await auth.resolve({
      credential: undefined,
      ctx: ctxWithEnv({
        AICORE_CLIENT_ID: "cid",
        AICORE_CLIENT_SECRET: "csec",
        AICORE_AUTH_URL: "https://auth",
        AICORE_BASE_URL: "https://api",
      }),
      signal: new AbortController().signal,
    });
    assert.ok(r);
    assert.match(r!.source ?? "", /legacy/);
    const parsed: BtpServiceKey = JSON.parse(r!.auth.apiKey!);
    assert.equal(parsed.clientid, "cid");
    assert.equal(parsed.serviceurls.AI_API_URL, "https://api");
  });

  it("returns undefined when no source is configured", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const r = await auth.resolve({
      credential: undefined,
      ctx: ctxWithEnv({}),
      signal: new AbortController().signal,
    });
    assert.equal(r, undefined);
  });

  it("survives an unparsable stored credential by falling through to ambient", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const r = await auth.resolve({
      credential: { type: "api_key", key: "{ mangled" },
      ctx: ctxWithEnv({ AICORE_SERVICE_KEY: JSON.stringify(USER_KEY_BLOB) }),
      signal: new AbortController().signal,
    });
    assert.ok(r, "expected fallback to env when stored credential is mangled");
    assert.match(r!.source ?? "", /env/);
  });

  it("prefers PI_SAP_AICORE_RESOURCE_GROUP env when stored credential lacks it", async () => {
    const auth = createSapAiCoreAuth(scriptedProver([]));
    const r = await auth.resolve({
      credential: { type: "api_key", key: JSON.stringify(USER_KEY_BLOB) },
      ctx: ctxWithEnv({ PI_SAP_AICORE_RESOURCE_GROUP: "team-beta" }),
      signal: new AbortController().signal,
    });
    assert.equal(r!.env?.PI_SAP_AICORE_RESOURCE_GROUP, "team-beta");
  });
});
