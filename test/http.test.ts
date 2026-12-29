// Tests for roam/core/http.ts — OAuth token cache + AiCoreClient URL construction
// + SSE decoder. Uses a fake fetch fn to avoid any real network I/O.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BtpServiceKey } from "../roam/core/config.ts";
import { AiCoreClient, TokenProvider, requestClient, sseJsonIterator } from "../roam/core/http.ts";

const KEY: BtpServiceKey = {
  clientid: "cid",
  clientsecret: "secret",
  url: "https://auth.example.com",
  serviceurls: { AI_API_URL: "https://api.example.com" },
};

/** Build a fake fetch that records calls and returns a scripted Response. */
function fakeFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : (input as any).url ?? String(input);
    return handler(url, init ?? {});
  }) as any;
}

describe("TokenProvider", () => {
  it("posts client_credentials + Basic auth to <url>/oauth/token", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody = "";
    const fetchImpl = fakeFetch(async (url, init) => {
      seenUrl = url;
      seenAuth = (init.headers as any).Authorization;
      seenBody = String(init.body);
      return new Response(
        JSON.stringify({ access_token: "tok-1", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const tp = new TokenProvider(() => 1_000_000, fetchImpl);
    const tok = await tp.getToken(KEY);
    assert.equal(tok, "tok-1");
    assert.equal(seenUrl, "https://auth.example.com/oauth/token");
    assert.match(seenAuth, /^Basic /);
    assert.match(seenBody, /grant_type=client_credentials/);
  });

  it("caches until near-expiry then refreshes", async () => {
    let calls = 0;
    const fetchImpl = fakeFetch(async () => {
      calls++;
      return new Response(
        JSON.stringify({ access_token: `tok-${calls}`, expires_in: 3600 }),
        { status: 200 },
      );
    });
    let now = 1_000_000;
    const tp = new TokenProvider(() => now, fetchImpl);
    assert.equal(await tp.getToken(KEY), "tok-1");
    assert.equal(await tp.getToken(KEY), "tok-1"); // cached
    // Jump to inside the early-refresh window (60_000ms before expiry).
    now += 3_600_000 - 30_000;
    assert.equal(await tp.getToken(KEY), "tok-2"); // refreshed
    assert.equal(calls, 2);
  });

  it("fetches one token for concurrent first calls", async () => {
    let calls = 0;
    const fetchImpl = fakeFetch(async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(JSON.stringify({ access_token: `tok-${calls}`, expires_in: 3600 }));
    });
    const tp = new TokenProvider(() => 0, fetchImpl);
    const tokens = await Promise.all([tp.getToken(KEY), tp.getToken(KEY)]);
    assert.deepEqual(tokens, ["tok-1", "tok-1"]);
    assert.equal(calls, 1);
  });

  it("throws with a redacted message on 401", async () => {
    const fetchImpl = fakeFetch(async () =>
      new Response("unauthorized", { status: 401, statusText: "Unauthorized" }),
    );
    const tp = new TokenProvider(() => 0, fetchImpl);
    await assert.rejects(() => tp.getToken(KEY), /401 Unauthorized/);
  });
});

describe("AiCoreClient URL construction", () => {
  it("prepends /v2/ to relative paths", async () => {
    let seenUrl = "";
    const tp = new TokenProvider(
      () => 0,
      fakeFetch(async () =>
        new Response(JSON.stringify({ access_token: "t", expires_in: 60 })),
      ),
    );
    const fetchImpl = fakeFetch(async (url) => {
      seenUrl = url;
      return new Response(JSON.stringify({ resources: [] }));
    });
    const client = new AiCoreClient(KEY, tp, fetchImpl);
    await client.get("lm/scenarios/foundation-models/models", "default");
    assert.equal(
      seenUrl,
      "https://api.example.com/v2/lm/scenarios/foundation-models/models",
    );
  });

  it("passes AI-Resource-Group + Bearer headers", async () => {
    const tp = new TokenProvider(
      () => 0,
      fakeFetch(async () =>
        new Response(JSON.stringify({ access_token: "abc", expires_in: 60 })),
      ),
    );
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = fakeFetch(async (_url, init) => {
      seenHeaders = init.headers as any;
      return new Response(JSON.stringify({ resources: [] }));
    });
    const client = new AiCoreClient(KEY, tp, fetchImpl);
    await client.get("lm/deployments", "team-a");
    assert.equal(seenHeaders["AI-Resource-Group"], "team-a");
    assert.equal(seenHeaders.Authorization, "Bearer abc");
  });

  it("appends query params", async () => {
    let seenUrl = "";
    const tp = new TokenProvider(
      () => 0,
      fakeFetch(async () =>
        new Response(JSON.stringify({ access_token: "t", expires_in: 60 })),
      ),
    );
    const fetchImpl = fakeFetch(async (url) => {
      seenUrl = url;
      return new Response(JSON.stringify({ resources: [{ id: "dep-1" }] }));
    });
    const client = new AiCoreClient(KEY, tp, fetchImpl);
    await client.resolveOrchestrationDeploymentId("default");
    assert.match(seenUrl, /scenarioId=orchestration/);
    assert.match(seenUrl, /status=RUNNING/);
  });

  it("caches orchestration deployment id per resource group", async () => {
    let deploymentCalls = 0;
    const tp = new TokenProvider(
      () => 0,
      fakeFetch(async () =>
        new Response(JSON.stringify({ access_token: "t", expires_in: 60 })),
      ),
    );
    const fetchImpl = fakeFetch(async (url) => {
      if (url.includes("lm/deployments")) {
        deploymentCalls++;
        return new Response(JSON.stringify({ resources: [{ id: "dep-1" }] }));
      }
      return new Response("nope", { status: 500 });
    });
    const client = new AiCoreClient(KEY, tp, fetchImpl);
    assert.equal(await client.resolveOrchestrationDeploymentId("rg"), "dep-1");
    assert.equal(await client.resolveOrchestrationDeploymentId("rg"), "dep-1");
    assert.equal(deploymentCalls, 1);
  });

  it("throws with actionable message when no RUNNING orchestration deployment exists", async () => {
    const tp = new TokenProvider(
      () => 0,
      fakeFetch(async () =>
        new Response(JSON.stringify({ access_token: "t", expires_in: 60 })),
      ),
    );
    const fetchImpl = fakeFetch(async () =>
      new Response(JSON.stringify({ resources: [] })),
    );
    const client = new AiCoreClient(KEY, tp, fetchImpl);
    await assert.rejects(
      () => client.resolveOrchestrationDeploymentId("empty-rg"),
      /No RUNNING orchestration deployment/,
    );
  });
});

describe("sseJsonIterator", () => {
  /** Turn a string of SSE text into a ReadableStream<Uint8Array>. */
  function toStream(text: string): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(text));
        controller.close();
      },
    });
  }

  it("yields JSON payloads from data: lines", async () => {
    const sse =
      'data: {"a":1}\n\n' +
      'data: {"b":2}\n\n';
    const out: unknown[] = [];
    for await (const chunk of sseJsonIterator(toStream(sse))) out.push(chunk);
    assert.deepEqual(out, [{ a: 1 }, { b: 2 }]);
  });

  it("stops at [DONE]", async () => {
    const sse =
      'data: {"a":1}\n\n' +
      'data: [DONE]\n\n' +
      'data: {"never":true}\n\n';
    const out: unknown[] = [];
    for await (const chunk of sseJsonIterator(toStream(sse))) out.push(chunk);
    assert.deepEqual(out, [{ a: 1 }]);
  });

  it("skips comments and non-data fields", async () => {
    const sse =
      ':heartbeat\n' +
      'event: message\n' +
      'data: {"only":"data"}\n\n';
    const out: unknown[] = [];
    for await (const chunk of sseJsonIterator(toStream(sse))) out.push(chunk);
    assert.deepEqual(out, [{ only: "data" }]);
  });

  it("handles CRLF line endings", async () => {
    const sse =
      'data: {"a":1}\r\n\r\n' +
      'data: {"b":2}\r\n\r\n';
    const out: unknown[] = [];
    for await (const chunk of sseJsonIterator(toStream(sse))) out.push(chunk);
    assert.deepEqual(out, [{ a: 1 }, { b: 2 }]);
  });
});

describe("requestClient", () => {
  it("signs with the host's bearer token at its API address, minting none", async () => {
    const seen: { url: string; auth: string }[] = [];
    const fetchImpl = fakeFetch(async (url, init) => {
      seen.push({ url, auth: (init.headers as any).Authorization });
      return new Response(JSON.stringify({ resources: [{ id: "dep-1" }] }));
    });
    const client = requestClient(
      { apiKey: "host-token", env: { PI_SAP_AICORE_API_URL: "https://api.example.com/" } },
      fetchImpl,
    );
    await client.resolveOrchestrationDeploymentId("default");
    assert.deepEqual(seen, [
      {
        url: "https://api.example.com/v2/lm/deployments?scenarioId=orchestration&status=RUNNING",
        auth: "Bearer host-token",
      },
    ]);
  });

  it("mints a token from a service key without an API address", async () => {
    const urls: string[] = [];
    const fetchImpl = fakeFetch(async (url) => {
      urls.push(url);
      return url.endsWith("/oauth/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 60 }))
        : new Response(JSON.stringify({ resources: [{ id: "dep-1" }] }));
    });
    const client = requestClient({ apiKey: JSON.stringify(KEY) }, fetchImpl);
    await client.resolveOrchestrationDeploymentId("default");
    assert.equal(urls[0], "https://auth.example.com/oauth/token");
  });

  it("takes the orchestration deployment its host resolved, asking AI Core nothing", async () => {
    const fetchImpl = fakeFetch(async () => {
      throw new Error("no request expected");
    });
    const client = requestClient(
      {
        apiKey: "host-token",
        env: {
          PI_SAP_AICORE_API_URL: "https://api.example.com",
          PI_SAP_AICORE_RESOURCE_GROUP: "team",
          PI_SAP_AICORE_ORCHESTRATION_DEPLOYMENT: "orch-1",
        },
      },
      fetchImpl,
    );
    assert.equal(await client.resolveOrchestrationDeploymentId("team"), "orch-1");
  });

  it("refuses a request without a credential", () => {
    assert.throws(() => requestClient({}), /no credential resolved/);
  });
});
