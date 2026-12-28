import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { PROVIDER_ID, SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import { sapAiCoreStreams } from "../roam/core/stream.ts";

const MODEL: Model<typeof SAP_AI_CORE_API> = {
  id: "example-model",
  name: "Example Model",
  api: SAP_AI_CORE_API,
  provider: PROVIDER_ID,
  baseUrl: "https://api.example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as Model<typeof SAP_AI_CORE_API>;

const API_KEY = JSON.stringify({
  clientid: "client",
  clientsecret: "secret",
  url: "https://auth.example.invalid",
  serviceurls: { AI_API_URL: "https://api.example.invalid" },
});

afterEach(() => mock.restoreAll());

describe("orchestration unsupported model errors", () => {
  for (const streamingSupported of [true, false]) {
    it(`tells the user to choose another model (${streamingSupported ? "stream" : "non-stream"})`, async () => {
      mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/oauth/token")) {
          return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
        }
        if (url.includes("/lm/deployments")) {
          return new Response(JSON.stringify({ resources: [{ id: "orchestration" }] }));
        }
        return new Response(
          JSON.stringify({ error: { message: "400 - Model name 'example-model' is not supported." } }),
          { status: 400, statusText: "Bad Request" },
        );
      });

      const stream = sapAiCoreStreams.stream(
        { ...MODEL, streamingSupported } as typeof MODEL,
        normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] }),
        { apiKey: API_KEY, env: { PI_SAP_AICORE_RESOURCE_GROUP: "team-a" } } as any,
      );
      for await (const _event of stream) {}
      const result = await stream.result();

      assert.equal(result.stopReason, "error");
      assert.match(
        result.errorMessage ?? "",
        /AI Core orchestration in resource group 'team-a' does not support model 'example-model'\. Choose another model\./,
      );
    });
  }
});
