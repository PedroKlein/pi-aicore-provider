import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import {
  normalizeContext,
  type AssistantMessageEvent,
  type Model,
} from "@earendil-works/pi-ai";
import {
  getApiProvider,
  unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import activate from "../src/pi.ts";
import { PROVIDER_ID, SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import {
  streamResponsesWith,
  type ResponsesStreamClient,
} from "../roam/core/responses-stream.ts";
import { sapAiCoreStreams } from "../roam/core/stream.ts";

const MODEL: Model<typeof SAP_AI_CORE_API> = {
  id: "example-model",
  name: "Example Model",
  api: SAP_AI_CORE_API,
  provider: PROVIDER_ID,
  baseUrl: "https://api.example.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
} as Model<typeof SAP_AI_CORE_API>;

const API_KEY = JSON.stringify({
  clientid: "client",
  clientsecret: "secret",
  url: "https://auth.example.com",
  serviceurls: { AI_API_URL: "https://api.example.com" },
});

function sseResponse(): Response {
  const body = [
    '{"request_id":"req-1","final_result":{"choices":[{"index":0,"finish_reason":"stop","delta":{"content":"ok"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}}',
    "[DONE]",
  ]
    .map((line) => `data: ${line}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-request-id": "req-1" },
  });
}

function completionResponse(): Response {
  return new Response(
    JSON.stringify({
      request_id: "req-1",
      final_result: {
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "ok" },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
    }),
    { status: 200, headers: { "x-request-id": "req-1" } },
  );
}

async function collect(
  stream: AsyncIterable<AssistantMessageEvent>,
  onEvent?: (event: AssistantMessageEvent) => void,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

afterEach(() => mock.restoreAll());

describe("provider request instrumentation", () => {
  it("runs orchestration hooks before sending, consuming, and normalizing", async () => {
    const order: string[] = [];
    let postedBody: unknown;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
      }
      if (url.includes("/lm/deployments")) {
        return new Response(JSON.stringify({ resources: [{ id: "deployment" }] }));
      }
      postedBody = JSON.parse(String(init?.body));
      return sseResponse();
    });

    const stream = sapAiCoreStreams.stream(
      MODEL,
      normalizeContext({
        systemPrompt: "base prompt",
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
      }),
      {
        apiKey: API_KEY,
        onPayload() {
          order.push("payload");
          return { replaced: true };
        },
        onResponse(response) {
          order.push(`response:${response.status}:${response.headers["x-request-id"]}`);
        },
        async onProviderStreamEvent() {
          await Promise.resolve();
          order.push("provider-event");
        },
      },
    );
    await collect(stream, (event) => {
      if (event.type === "text_delta") order.push("normalized");
    });

    assert.deepEqual(postedBody, { replaced: true });
    assert.deepEqual(order, [
      "payload",
      "response:200:req-1",
      "provider-event",
      "normalized",
    ]);
  });

  it("runs non-streaming hooks before sending and normalizing", async () => {
    const order: string[] = [];
    let postedBody: unknown;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
      }
      if (url.includes("/lm/deployments")) {
        return new Response(JSON.stringify({ resources: [{ id: "deployment" }] }));
      }
      postedBody = JSON.parse(String(init?.body));
      return completionResponse();
    });

    const stream = sapAiCoreStreams.stream(
      { ...MODEL, streamingSupported: false } as typeof MODEL,
      normalizeContext({
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
      }),
      {
        apiKey: API_KEY,
        onPayload() {
          order.push("payload");
          return { replaced: true };
        },
        onResponse(response) {
          order.push(`response:${response.status}:${response.headers["x-request-id"]}`);
        },
        async onProviderStreamEvent() {
          await Promise.resolve();
          order.push("provider-event");
        },
      },
    );
    await collect(stream, (event) => {
      if (event.type === "text_delta") order.push("normalized");
    });

    assert.deepEqual(postedBody, { replaced: true });
    assert.deepEqual(order, [
      "payload",
      "response:200:req-1",
      "provider-event",
      "normalized",
    ]);
  });

  it("runs Responses hooks before sending, consuming, and normalizing", async () => {
    const order: string[] = [];
    let postedBody: unknown;
    const rawEvent = {
      type: "response.completed",
      response: {
        id: "resp-1",
        status: "completed",
        output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    };
    const client: ResponsesStreamClient = {
      async postStream(_path, _resourceGroup, body, options) {
        postedBody = body;
        await options?.onResponse?.({
          status: 200,
          headers: { "x-request-id": "req-1" },
        });
        return {
          async *[Symbol.asyncIterator]() {
            order.push("body");
            yield rawEvent;
          },
        };
      },
    };

    const stream = streamResponsesWith(
      client,
      "deployment",
      "default",
      MODEL,
      normalizeContext({
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
      }),
      {
        onPayload() {
          order.push("payload");
          return { replaced: true };
        },
        onResponse(response) {
          order.push(`response:${response.status}:${response.headers["x-request-id"]}`);
        },
        async onProviderStreamEvent(event) {
          assert.equal(event, rawEvent);
          await Promise.resolve();
          order.push("provider-event");
        },
      },
    );
    await collect(stream, (event) => {
      if (event.type === "done") order.push("normalized");
    });

    assert.deepEqual(postedBody, { replaced: true });
    assert.deepEqual(order, [
      "payload",
      "response:200:req-1",
      "body",
      "provider-event",
      "normalized",
    ]);
  });

  it("keeps gateway aliases routable through the registered provider without a global API shim", async () => {
    const envNames = [
      "AICORE_SERVICE_KEY",
      "AICORE_CLIENT_ID",
      "AICORE_CLIENT_SECRET",
      "AICORE_AUTH_URL",
      "AICORE_BASE_URL",
      "PI_SAP_AICORE_KEY_FILE",
    ] as const;
    const previous = Object.fromEntries(
      envNames.map((name) => [name, process.env[name]]),
    );
    for (const name of envNames) delete process.env[name];
    process.env.PI_SAP_AICORE_KEY_FILE = "/definitely/missing/aicore-key.json";
    unregisterApiProviders("pi-aicore-provider");

    try {
      const registerProvider = mock.fn();
      await activate({
        registerProvider,
        on: mock.fn(),
      } as unknown as ExtensionAPI);

      assert.equal(registerProvider.mock.callCount(), 1);
      assert.equal(getApiProvider(SAP_AI_CORE_API), undefined);
      const registration = registerProvider.mock.calls[0];
      assert.ok(registration);
      const provider = registration.arguments[0] as {
        streamSimple: typeof sapAiCoreStreams.streamSimple;
      };

      mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/oauth/token")) {
          return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }));
        }
        if (url.includes("/lm/deployments")) {
          return new Response(JSON.stringify({ resources: [{ id: "deployment" }] }));
        }
        return sseResponse();
      });

      const events = await collect(
        provider.streamSimple(
          { ...MODEL, provider: "gateway" },
          normalizeContext({
            messages: [{ role: "user", content: "hello", timestamp: 0 }],
          }),
          { apiKey: API_KEY },
        ),
      );

      assert.ok(events.some((event) => event.type === "text_delta"));
      assert.equal(events.at(-1)?.type, "done");
    } finally {
      unregisterApiProviders("pi-aicore-provider");
      for (const name of envNames) {
        const value = previous[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
