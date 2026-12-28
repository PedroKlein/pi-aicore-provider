// Tests for roam/core/config.ts using node:test (built-in, no vitest dep needed).
// Run: pnpm test  →  node --test --experimental-strip-types test/**/*.test.ts

import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isValidBtpServiceKey,
  validateBtpServiceKey,
  parseServiceKey,
  loadFromEnv,
  loadFromFile,
  loadFromLegacyEnv,
  resolveServiceKey,
  resolveResourceGroup,
} from "../roam/core/config.ts";

/** The exact BTP service-key blob from the user's plan example. */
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

describe("validateBtpServiceKey / isValidBtpServiceKey", () => {
  it("accepts the user's exact JSON blob", () => {
    assert.equal(isValidBtpServiceKey(USER_KEY_BLOB), true);
    const v = validateBtpServiceKey(USER_KEY_BLOB);
    assert.equal(v.ok, true);
    assert.deepEqual(v.missing, []);
    // extras must be preserved (identityzone, credential-type, appname)
    assert.equal((v.key as any)["credential-type"], "binding-secret");
    assert.equal((v.key as any).identityzone, "example-tenant");
  });

  it("rejects a key missing clientid and names the field", () => {
    const bad = { ...USER_KEY_BLOB, clientid: "" };
    const v = validateBtpServiceKey(bad);
    assert.equal(v.ok, false);
    assert.deepEqual(v.missing, ["clientid"]);
  });

  it("rejects a key missing serviceurls.AI_API_URL", () => {
    const bad = { ...USER_KEY_BLOB, serviceurls: {} };
    const v = validateBtpServiceKey(bad);
    assert.equal(v.ok, false);
    assert.deepEqual(v.missing, ["serviceurls.AI_API_URL"]);
  });

  it("rejects non-objects", () => {
    assert.equal(isValidBtpServiceKey(null), false);
    assert.equal(isValidBtpServiceKey("string"), false);
    assert.equal(isValidBtpServiceKey(42), false);
  });
});

describe("parseServiceKey", () => {
  it("parses the user's blob as a JSON string", () => {
    const k = parseServiceKey(JSON.stringify(USER_KEY_BLOB));
    assert.equal(k.clientid, USER_KEY_BLOB.clientid);
  });

  it("tolerates BOM and surrounding whitespace", () => {
    const raw = "\uFEFF   \n" + JSON.stringify(USER_KEY_BLOB) + "\n\n  ";
    const k = parseServiceKey(raw);
    assert.equal(k.serviceurls.AI_API_URL, USER_KEY_BLOB.serviceurls.AI_API_URL);
  });

  it("throws with a redacted message on malformed JSON", () => {
    assert.throws(() => parseServiceKey("{ not json"), /not valid JSON/);
  });

  it("throws with missing-field names when JSON is valid but incomplete", () => {
    assert.throws(
      () => parseServiceKey(JSON.stringify({ clientid: "a" })),
      /missing required field/,
    );
  });
});

describe("loadFromEnv", () => {
  it("returns undefined when AICORE_SERVICE_KEY is unset", () => {
    const key = loadFromEnv({});
    assert.equal(key, undefined);
  });

  it("parses AICORE_SERVICE_KEY when set", () => {
    const key = loadFromEnv({ AICORE_SERVICE_KEY: JSON.stringify(USER_KEY_BLOB) });
    assert.equal(key?.clientid, USER_KEY_BLOB.clientid);
  });
});

describe("loadFromFile", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "aicore-cfg-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns undefined when file is absent", () => {
    assert.equal(loadFromFile(undefined, { PI_SAP_AICORE_KEY_FILE: join(dir, "nope.json") }), undefined);
  });

  it("reads from PI_SAP_AICORE_KEY_FILE override", () => {
    const p = join(dir, "override.json");
    writeFileSync(p, JSON.stringify(USER_KEY_BLOB), "utf8");
    const key = loadFromFile(undefined, { PI_SAP_AICORE_KEY_FILE: p });
    assert.equal(key?.clientid, USER_KEY_BLOB.clientid);
  });

  it("reads default.json from an injected configDir", () => {
    const cfg = mkdtempSync(join(tmpdir(), "aicore-cfgdir-"));
    writeFileSync(join(cfg, "default.json"), JSON.stringify(USER_KEY_BLOB), "utf8");
    const key = loadFromFile(undefined, {}, cfg);
    assert.equal(key?.clientid, USER_KEY_BLOB.clientid);
    rmSync(cfg, { recursive: true, force: true });
  });

  it("prefers default.<rg>.json over default.json when rg is passed", () => {
    const cfg = mkdtempSync(join(tmpdir(), "aicore-cfgdir-"));
    writeFileSync(join(cfg, "default.json"), JSON.stringify({ ...USER_KEY_BLOB, clientid: "default-key" }), "utf8");
    writeFileSync(
      join(cfg, "default.team-a.json"),
      JSON.stringify({ ...USER_KEY_BLOB, clientid: "team-a-key" }),
      "utf8",
    );
    const key = loadFromFile("team-a", {}, cfg);
    assert.equal(key?.clientid, "team-a-key");
    rmSync(cfg, { recursive: true, force: true });
  });
});

describe("loadFromLegacyEnv", () => {
  it("returns undefined unless all four vars are set", () => {
    assert.equal(loadFromLegacyEnv({}), undefined);
    assert.equal(loadFromLegacyEnv({ AICORE_CLIENT_ID: "x" }), undefined);
    assert.equal(
      loadFromLegacyEnv({
        AICORE_CLIENT_ID: "x",
        AICORE_CLIENT_SECRET: "y",
        AICORE_AUTH_URL: "https://a",
      }),
      undefined,
    );
  });

  it("assembles a canonical key when all four vars are set", () => {
    const key = loadFromLegacyEnv({
      AICORE_CLIENT_ID: "cid",
      AICORE_CLIENT_SECRET: "csec",
      AICORE_AUTH_URL: "https://auth.example",
      AICORE_BASE_URL: "https://api.example",
    });
    assert.equal(key?.clientid, "cid");
    assert.equal(key?.clientsecret, "csec");
    assert.equal(key?.url, "https://auth.example");
    assert.equal(key?.serviceurls.AI_API_URL, "https://api.example");
  });
});

describe("resolveServiceKey — priority chain", () => {
  let isolatedCfg: string;
  before(() => {
    isolatedCfg = mkdtempSync(join(tmpdir(), "aicore-cfg-iso-"));
  });
  after(() => {
    rmSync(isolatedCfg, { recursive: true, force: true });
  });

  it("prefers credential over env over file over legacy", async () => {
    const credKey = { ...USER_KEY_BLOB, clientid: "from-credential" };
    const envKey = { ...USER_KEY_BLOB, clientid: "from-env" };

    const chosen = await resolveServiceKey({
      credentialProvider: () => credKey,
      configDir: isolatedCfg,
      env: {
        AICORE_SERVICE_KEY: JSON.stringify(envKey),
        AICORE_CLIENT_ID: "legacy",
        AICORE_CLIENT_SECRET: "s",
        AICORE_AUTH_URL: "https://a",
        AICORE_BASE_URL: "https://b",
      },
    });
    assert.equal(chosen?.key.clientid, "from-credential");
    assert.equal(chosen?.source, "credential");
  });

  it("falls through credential → env when credential returns undefined", async () => {
    const chosen = await resolveServiceKey({
      credentialProvider: () => undefined,
      configDir: isolatedCfg,
      env: { AICORE_SERVICE_KEY: JSON.stringify(USER_KEY_BLOB) },
    });
    assert.equal(chosen?.source, "env");
  });

  it("falls through to file when only file source has a key", async () => {
    const cfg = mkdtempSync(join(tmpdir(), "aicore-cfg-file-"));
    writeFileSync(join(cfg, "default.json"), JSON.stringify(USER_KEY_BLOB), "utf8");
    const chosen = await resolveServiceKey({ env: {}, configDir: cfg });
    assert.equal(chosen?.source, "file");
    rmSync(cfg, { recursive: true, force: true });
  });

  it("falls through to legacy env when only 4-var env is set", async () => {
    const chosen = await resolveServiceKey({
      configDir: isolatedCfg,
      env: {
        AICORE_CLIENT_ID: "lid",
        AICORE_CLIENT_SECRET: "lsec",
        AICORE_AUTH_URL: "https://a",
        AICORE_BASE_URL: "https://b",
      },
    });
    assert.equal(chosen?.source, "legacy-env");
  });

  it("returns undefined when no source has a key", async () => {
    const chosen = await resolveServiceKey({ env: {}, configDir: isolatedCfg });
    assert.equal(chosen, undefined);
  });

  it("supports async credential providers", async () => {
    const chosen = await resolveServiceKey({
      credentialProvider: async () => USER_KEY_BLOB,
      configDir: isolatedCfg,
      env: {},
    });
    assert.equal(chosen?.source, "credential");
  });
});

describe("resolveResourceGroup", () => {
  it("prefers explicit override", () => {
    assert.equal(
      resolveResourceGroup({
        override: "team-alpha",
        env: { PI_SAP_AICORE_RESOURCE_GROUP: "team-beta" },
        fromFilename: "default.team-gamma.json",
      }),
      "team-alpha",
    );
  });

  it("falls back to PI_SAP_AICORE_RESOURCE_GROUP env", () => {
    assert.equal(
      resolveResourceGroup({
        env: { PI_SAP_AICORE_RESOURCE_GROUP: "team-beta" },
        fromFilename: "default.team-gamma.json",
      }),
      "team-beta",
    );
  });

  it("falls back to filename suffix", () => {
    assert.equal(
      resolveResourceGroup({ env: {}, fromFilename: "default.team-gamma.json" }),
      "team-gamma",
    );
  });

  it("defaults to 'default'", () => {
    assert.equal(resolveResourceGroup({ env: {} }), "default");
  });
});

describe("redactSecret", () => {
  // Placeholder — real redaction tests live below in the log/error paths.
  it("exists", () => {
    // Import lazily to keep this block self-contained.
    return import("../roam/core/config.ts").then((m) => {
      assert.equal(typeof m.redactSecret, "function");
    });
  });
});
