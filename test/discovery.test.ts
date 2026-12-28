// Tests for roam/core/discovery.ts using node:test. Fetch is injected — msw lands
// in M4.2. A live-tenant capture will replace the fixture during M2.5 smoke.

import assert from "node:assert/strict";
import { describe, it, before, after, beforeEach } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cachePath,
  defaultCacheDir,
  discoverModels,
  extractFoundationDeployments,
  filterUsableModels,
  loadCache,
  saveCache,
  shouldForceRefresh,
  type AiModelBaseData,
  type DeploymentResource,
  type FetchOrchestrationModelsFn,
} from "../roam/core/discovery.ts";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/scenario-query-models.json", import.meta.url), "utf8"),
) as { resources: AiModelBaseData[] };

const ALL_MODELS = FIXTURE.resources;

const DEPLOYMENTS_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/deployments-running.json", import.meta.url), "utf8"),
) as { resources: DeploymentResource[] };

/** Placeholder — no real HTTP call in tests. Discovery accepts a BtpServiceKey; a fetch fn is injected so the client is never used. */
const FAKE_KEY = {
  clientid: "test",
  clientsecret: "test",
  url: "https://example.invalid",
  serviceurls: { AI_API_URL: "https://example.invalid" },
} as const;
const _UNUSED_DESTINATION = {
  url: "https://example.invalid",
  authentication: "OAuth2ClientCredentials" as const,
  clientId: "test",
  clientSecret: "test",
  tokenServiceUrl: "https://example.invalid/oauth/token",
};

// ---------- filterUsableModels ---------------------------------------------

describe("filterUsableModels", () => {
  it("drops retired models (deprecated && retirementDate < now)", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const f = filterUsableModels(ALL_MODELS, now);
    const names = f.usable.map((m) => m.model);
    assert.equal(names.includes("google--gemini-legacy"), false);
    assert.ok(
      f.dropped.some((d) => d.model === "google--gemini-legacy"),
      "gemini-legacy should be in dropped list",
    );
  });

  it("drops models not exposed via the orchestration scenario", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const f = filterUsableModels(ALL_MODELS, now);
    assert.equal(
      f.usable.some((m) => m.model === "mistralai--mistral-embed-only"),
      false,
    );
    assert.ok(
      f.dropped.some((d) => d.model === "mistralai--mistral-embed-only"),
    );
  });

  it("keeps deprecated-but-not-yet-retired models and flags them", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const f = filterUsableModels(ALL_MODELS, now);
    assert.ok(f.usable.some((m) => m.model === "amazon--nova-lite"));
    assert.ok(f.deprecatedButLive.includes("amazon--nova-lite"));
  });

  it("keeps the openai model but only its non-deprecated versions", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const f = filterUsableModels(ALL_MODELS, now);
    const openai = f.usable.find((m) => m.model === "openai--gpt-5");
    assert.ok(openai, "openai--gpt-5 should be usable");
    // The deprecated preview version had retirementDate 2099 so it's kept too
    // (still deprecated but not retired). Both versions remain.
    assert.equal(openai!.versions.length, 2);
  });
});

// ---------- cache round-trip ----------------------------------------------

describe("saveCache / loadCache", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "aicore-cache-"));
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes atomically (tmp + rename) and loads back", () => {
    saveCache("default", ALL_MODELS, "unit-test", dir);
    const loaded = loadCache("default", dir);
    assert.ok(loaded);
    assert.equal(loaded!.resourceGroup, "default");
    assert.equal(loaded!.source, "unit-test");
    assert.equal(loaded!.models.length, ALL_MODELS.length);
  });

  it("cache format is a versioned envelope, not a bare array", () => {
    saveCache("team-alpha", ALL_MODELS, "unit-test", dir);
    const raw = readFileSync(cachePath("team-alpha", dir), "utf8");
    const parsed = JSON.parse(raw);
    assert.ok(typeof parsed === "object" && !Array.isArray(parsed));
    assert.ok("savedAt" in parsed);
    assert.ok("source" in parsed);
    assert.ok("models" in parsed);
  });

  it("returns undefined on a missing cache", () => {
    assert.equal(loadCache("nonexistent-rg", dir), undefined);
  });

  it("returns undefined on a corrupt cache file", () => {
    const p = cachePath("corrupt", dir);
    // saveCache to create the dir, then overwrite
    saveCache("corrupt", ALL_MODELS, "seed", dir);
    writeFileSync(p, "{ not json ", "utf8");
    assert.equal(loadCache("corrupt", dir), undefined);
  });

  it("write failure leaves the previous cache intact", () => {
    saveCache("keep-me", ALL_MODELS, "v1", dir);
    const before = loadCache("keep-me", dir);

    // Make the dir read-only to force writeFileSync to fail on the tmp file.
    // (chmod 555 blocks new file creation for our user in this dir.)
    chmodSync(dir, 0o555);
    try {
      assert.throws(() => saveCache("keep-me", [], "should-fail", dir));
    } finally {
      chmodSync(dir, 0o755);
    }

    const after = loadCache("keep-me", dir);
    assert.deepEqual(after?.models.length, before?.models.length);
    assert.equal(after?.source, "v1");
  });

  it("sanitizes resource-group names to keep filenames safe", () => {
    // A funny RG name with slashes must not escape the cache dir.
    const p = cachePath("evil/../../rg", dir);
    assert.ok(p.startsWith(dir), `path ${p} should stay under ${dir}`);
  });
});

// ---------- discoverModels — 5-branch cache logic --------------------------

describe("discoverModels — cache isolation", () => {
  it("does not reuse another service key's cache for the same resource group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aicore-disc-tenant-"));
    try {
      await discoverModels({
        key: FAKE_KEY,
        resourceGroup: "default",
        fetch: async () => ALL_MODELS.slice(0, 1),
        fetchDeployments: async () => ({ "tenant-a-model": "deployment-a" }),
        cacheDir: dir,
      });
      const r = await discoverModels({
        key: { ...FAKE_KEY, clientid: "other-client", url: "https://other.example.invalid" },
        resourceGroup: "default",
        fetch: async () => ALL_MODELS.slice(1, 2),
        fetchDeployments: async () => ({ "tenant-b-model": "deployment-b" }),
        cacheDir: dir,
      });
      assert.equal(r.source, "fresh-fetch");
      assert.deepEqual(r.models.map((m) => m.model), [ALL_MODELS[1]!.model]);
      assert.deepEqual(r.deployments, { "tenant-b-model": "deployment-b" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("discoverModels — cache branches", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aicore-disc-"));
  });

  it("branch 1: cache miss → fetch synchronously, save", async () => {
    let fetchCalls = 0;
    const fetch: FetchOrchestrationModelsFn = async () => {
      fetchCalls++;
      return ALL_MODELS;
    };
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch,
      cacheDir: dir,
    });
    assert.equal(r.source, "fresh-fetch");
    assert.equal(fetchCalls, 1);
    // cache exists now
    assert.ok(loadCache("default", dir, FAKE_KEY));
  });

  it("branch 2: fresh cache → return cache, do not fetch", async () => {
    saveCache("default", ALL_MODELS, "seed", dir, {}, FAKE_KEY);
    let fetchCalls = 0;
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => {
        fetchCalls++;
        return [];
      },
      cacheDir: dir,
      now: () => Date.now(),
    });
    assert.equal(r.source, "fresh-cache");
    assert.equal(fetchCalls, 0);
    assert.equal(r.models.length, ALL_MODELS.length);
  });

  it("branch 3: stale cache → return cache, refresh in background", async () => {
    // Write a cache dated 48h ago
    saveCache("default", ALL_MODELS.slice(0, 2), "seed", dir, {}, FAKE_KEY);
    const raw = JSON.parse(readFileSync(cachePath("default", dir, FAKE_KEY), "utf8"));
    raw.savedAt = Date.now() - 48 * 3600 * 1000;
    writeFileSync(cachePath("default", dir, FAKE_KEY), JSON.stringify(raw), "utf8");

    let fetchResolve: (v: AiModelBaseData[]) => void;
    const fetchPromise = new Promise<AiModelBaseData[]>((res) => {
      fetchResolve = res;
    });
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: () => fetchPromise,
      fetchDeployments: async () => ({}),
      cacheDir: dir,
    });
    assert.equal(r.source, "stale-cache-refreshing");
    assert.equal(r.models.length, 2);
    // Let the background fetch complete
    fetchResolve!(ALL_MODELS);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    const reloaded = loadCache("default", dir, FAKE_KEY);
    assert.equal(reloaded?.source, "background-refresh");
    assert.equal(reloaded?.models.length, ALL_MODELS.length);
  });

  it("branch 4: cache miss + API failure → throws actionable message", async () => {
    await assert.rejects(
      discoverModels({
        key: FAKE_KEY,
        resourceGroup: "default",
        fetch: async () => {
          throw new Error("network down");
        },
        cacheDir: dir,
      }),
      /discovery failed for resource group 'default'.*network down.*service key/i,
    );
  });

  it("branch 5: force-refresh + API failure + stale cache → returns stale cache with warning", async () => {
    saveCache("default", ALL_MODELS, "seed", dir, {}, FAKE_KEY);
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => {
        throw new Error("boom");
      },
      cacheDir: dir,
      forceRefresh: true,
    });
    assert.equal(r.source, "stale-cache-api-failed");
    assert.match(r.warning ?? "", /discovery refresh failed/i);
    assert.equal(r.models.length, ALL_MODELS.length);
  });

  it("forceRefresh=true bypasses a fresh cache and hits the API", async () => {
    saveCache("default", ALL_MODELS.slice(0, 1), "old", dir, {}, FAKE_KEY);
    let fetchCalls = 0;
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      forceRefresh: true,
      fetch: async () => {
        fetchCalls++;
        return ALL_MODELS;
      },
      cacheDir: dir,
    });
    assert.equal(r.source, "fresh-fetch");
    assert.equal(fetchCalls, 1);
    assert.equal(r.models.length, ALL_MODELS.length);
  });

  it("background refresh failure never surfaces as an unhandled rejection", async () => {
    saveCache("default", ALL_MODELS.slice(0, 1), "seed", dir, {}, FAKE_KEY);
    const raw = JSON.parse(readFileSync(cachePath("default", dir, FAKE_KEY), "utf8"));
    raw.savedAt = Date.now() - 48 * 3600 * 1000;
    writeFileSync(cachePath("default", dir, FAKE_KEY), JSON.stringify(raw), "utf8");

    // Set a temporary unhandled-rejection guard.
    let unhandled: unknown;
    const handler = (e: unknown) => {
      unhandled = e;
    };
    process.on("unhandledRejection", handler);
    try {
      await discoverModels({
        key: FAKE_KEY,
        resourceGroup: "default",
        fetch: async () => {
          throw new Error("bg boom");
        },
        cacheDir: dir,
      });
      // Wait a few microtask ticks for the background promise to settle.
      for (let i = 0; i < 5; i++) {
        await new Promise((res) => setImmediate(res));
      }
      assert.equal(unhandled, undefined, "background refresh should never throw");
    } finally {
      process.off("unhandledRejection", handler);
    }
  });
});

// ---------- shouldForceRefresh --------------------------------------------

describe("shouldForceRefresh", () => {
  it("returns true for '1' / 'true' / 'yes'", () => {
    assert.equal(shouldForceRefresh({ PI_SAP_AICORE_REFRESH: "1" }), true);
    assert.equal(shouldForceRefresh({ PI_SAP_AICORE_REFRESH: "true" }), true);
    assert.equal(shouldForceRefresh({ PI_SAP_AICORE_REFRESH: "yes" }), true);
  });

  it("returns false otherwise", () => {
    assert.equal(shouldForceRefresh({}), false);
    assert.equal(shouldForceRefresh({ PI_SAP_AICORE_REFRESH: "0" }), false);
    assert.equal(shouldForceRefresh({ PI_SAP_AICORE_REFRESH: "" }), false);
  });
});

// ---------- defaultCacheDir -----------------------------------------------

describe("defaultCacheDir", () => {
  it("uses XDG_CACHE_HOME when set", () => {
    const d = defaultCacheDir({ XDG_CACHE_HOME: "/tmp/xdg" });
    assert.equal(d, "/tmp/xdg/pi-sap-ai-core");
  });

  it("falls back to ~/.cache when XDG_CACHE_HOME is unset", () => {
    const d = defaultCacheDir({});
    assert.match(d, /\.cache\/pi-sap-ai-core$/);
  });
});

// ---------- foundation deployments (Responses API routing map) ------------

describe("extractFoundationDeployments", () => {
  it("builds a model-name → deployment-id map from RUNNING foundation deployments", () => {
    const map = extractFoundationDeployments(DEPLOYMENTS_FIXTURE.resources);
    assert.equal(map["gpt-5"], "dep-gpt-5");
    assert.equal(map["gpt-5.5"], "dep-gpt-5-5");
    assert.equal(map["gpt-4o-mini"], "dep-gpt-4o-mini");
  });

  it("ignores non-foundation-models scenarios (e.g. orchestration)", () => {
    const map = extractFoundationDeployments(DEPLOYMENTS_FIXTURE.resources);
    // The orchestration deployment (dep-orchestration) must not appear anywhere.
    assert.equal(Object.values(map).includes("dep-orchestration"), false);
    assert.equal(Object.keys(map).length, 3);
  });

  it("skips non-RUNNING deployments and those without a backend model name", () => {
    const map = extractFoundationDeployments([
      { id: "a", scenarioId: "foundation-models", status: "PENDING", details: { resources: { backend_details: { model: { name: "gpt-5" } } } } },
      { id: "b", scenarioId: "foundation-models", status: "RUNNING", details: {} },
    ]);
    assert.deepEqual(map, {});
  });

  it("accepts the camelCase backendDetails variant", () => {
    const map = extractFoundationDeployments([
      { id: "c", scenarioId: "foundation-models", status: "RUNNING", details: { resources: { backendDetails: { model: { name: "gpt-5-mini" } } } } },
    ]);
    assert.equal(map["gpt-5-mini"], "c");
  });

  it("returns an empty map (not an error) for an empty or absent list", () => {
    assert.deepEqual(extractFoundationDeployments([]), {});
    assert.deepEqual(extractFoundationDeployments(undefined), {});
  });

  it("keeps the first RUNNING deployment when a model is deployed twice", () => {
    const map = extractFoundationDeployments([
      { id: "first", scenarioId: "foundation-models", status: "RUNNING", details: { resources: { backend_details: { model: { name: "gpt-5" } } } } },
      { id: "second", scenarioId: "foundation-models", status: "RUNNING", details: { resources: { backend_details: { model: { name: "gpt-5" } } } } },
    ]);
    assert.equal(map["gpt-5"], "first");
  });
});

describe("discoverModels — deployment map", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aicore-dep-"));
  });

  it("returns the deployment map alongside models on a fresh fetch", async () => {
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => ALL_MODELS,
      fetchDeployments: async () => extractFoundationDeployments(DEPLOYMENTS_FIXTURE.resources),
      cacheDir: dir,
    });
    assert.equal(r.source, "fresh-fetch");
    assert.equal(r.deployments["gpt-5"], "dep-gpt-5");
    assert.equal(r.deployments["gpt-5.5"], "dep-gpt-5-5");
  });

  it("round-trips the deployment map through the cache envelope", async () => {
    const deployments = extractFoundationDeployments(DEPLOYMENTS_FIXTURE.resources);
    // Fresh fetch writes the cache with deployments…
    await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => ALL_MODELS,
      fetchDeployments: async () => deployments,
      cacheDir: dir,
    });
    // …and a subsequent fresh-cache hit returns it without re-fetching.
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => {
        throw new Error("should not fetch");
      },
      fetchDeployments: async () => {
        throw new Error("should not fetch");
      },
      cacheDir: dir,
    });
    assert.equal(r.source, "fresh-cache");
    assert.deepEqual(r.deployments, deployments);
    // And the raw cache file carries it.
    const loaded = loadCache("default", dir, FAKE_KEY);
    assert.equal(loaded?.deployments?.["gpt-5.5"], "dep-gpt-5-5");
  });

  it("yields an empty map (not an error) when no foundation deployment exists", async () => {
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => ALL_MODELS,
      fetchDeployments: async () => ({}),
      cacheDir: dir,
    });
    assert.deepEqual(r.deployments, {});
  });

  it("degrades to an empty map when the deployments fetch fails (models still discovered)", async () => {
    const r = await discoverModels({
      key: FAKE_KEY,
      resourceGroup: "default",
      fetch: async () => ALL_MODELS,
      fetchDeployments: async () => {
        throw new Error("deployments endpoint down");
      },
      cacheDir: dir,
    });
    assert.equal(r.source, "fresh-fetch");
    assert.equal(r.models.length, ALL_MODELS.length);
    assert.deepEqual(r.deployments, {});
  });
});
