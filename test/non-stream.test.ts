// Tests for roam/core/non-stream.ts pure helpers. Full request/response tests
// with mocked HTTP land in M4.3 (msw scaffolding is M4.2).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Type } from "typebox";
import type { Context, Model, Tool } from "@earendil-works/pi-ai";
import { SAP_AI_CORE_API, toPiModels } from "../roam/core/mapping.ts";
import {
  buildOrchestrationConfig,
  toOrchestrationTools,
} from "../roam/core/non-stream.ts";
import type { AiModelBaseData } from "../roam/core/discovery.ts";

const TEST_MODEL: Model<typeof SAP_AI_CORE_API> = {
  id: "claude-4.5-sonnet",
  name: "Claude Sonnet 4.5",
  api: SAP_AI_CORE_API as any,
  provider: "sap-ai-core",
  baseUrl: "",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4096,
};

// ---------- buildOrchestrationConfig -------------------------------------

describe("buildOrchestrationConfig", () => {
  it("uses the SAP-native name after Pi restores the model from JSON", () => {
    const [mapped] = toPiModels([
      {
        model: "anthropic--claude-4.5-sonnet",
        executableId: "orchestration",
        description: "Sonnet",
        allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
        versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 200_000 }],
      } as AiModelBaseData,
    ]);
    const restored = JSON.parse(JSON.stringify(mapped));
    const cfg = buildOrchestrationConfig(restored, { messages: [] });
    assert.equal(
      (cfg.promptTemplating.model as any).name,
      "anthropic--claude-4.5-sonnet",
    );
  });

  it("falls back to the pi id for models without an AI Core name", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] });
    assert.equal((cfg.promptTemplating.model as any).name, "claude-4.5-sonnet");
  });

  it("uses model.maxTokens as default max_tokens", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] });
    assert.equal((cfg.promptTemplating.model as any).params.max_tokens, 4096);
  });

  it("options.maxTokens overrides model.maxTokens", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] }, { maxTokens: 512 });
    assert.equal((cfg.promptTemplating.model as any).params.max_tokens, 512);
  });

  it("options.temperature is forwarded", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] }, { temperature: 0.3 });
    assert.equal((cfg.promptTemplating.model as any).params.temperature, 0.3);
  });

  it("samplingParams are merged into params", () => {
    const cfg = buildOrchestrationConfig(
      TEST_MODEL,
      { messages: [] },
      { samplingParams: { top_p: 0.95, reasoning_effort: "high" } as any },
    );
    assert.equal((cfg.promptTemplating.model as any).params.top_p, 0.95);
    assert.equal(
      (cfg.promptTemplating.model as any).params.reasoning_effort,
      "high",
    );
  });

  it("prompt.template is always an empty array (no static templating)", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] });
    assert.deepEqual((cfg.promptTemplating.prompt as any).template, []);
  });

  it("resolves transcript tool deltas", () => {
    const tool: Tool<any> = {
      name: "get_weather",
      description: "Return the weather",
      parameters: Type.Object({ city: Type.String() }) as any,
    };
    const context = {
      messages: [
        { role: "system", content: "rules", toolsAdded: [tool], timestamp: 0 },
        { role: "user", content: "weather", timestamp: 1 },
      ],
    } as unknown as Context;
    const cfg = buildOrchestrationConfig(TEST_MODEL, context);
    const promptTools = (cfg.promptTemplating.prompt as any).tools;
    assert.equal(promptTools[0].function.name, "get_weather");
  });

  it("passes tools onto the prompt template config", () => {
    const tool: Tool<any> = {
      name: "get_weather",
      description: "Return the weather",
      parameters: Type.Object({ city: Type.String() }) as any,
    };
    const context: Context = { messages: [], tools: [tool] };
    const cfg = buildOrchestrationConfig(TEST_MODEL, context);
    const promptTools = (cfg.promptTemplating.prompt as any).tools;
    assert.ok(Array.isArray(promptTools));
    assert.equal(promptTools[0].type, "function");
    assert.equal(promptTools[0].function.name, "get_weather");
    assert.ok(promptTools[0].function.parameters);
  });
});

// ---------- toOrchestrationTools -----------------------------------------

describe("toOrchestrationTools", () => {
  it("returns undefined when there are no tools", () => {
    assert.equal(toOrchestrationTools(undefined), undefined);
    assert.equal(toOrchestrationTools([]), undefined);
  });

  it("maps each pi Tool to a ChatCompletionTool", () => {
    const tools: Tool<any>[] = [
      { name: "a", description: "aaa", parameters: Type.Object({}) as any },
      {
        name: "b",
        description: "bbb",
        parameters: Type.Object({ x: Type.Number() }) as any,
      },
    ];
    const out = toOrchestrationTools(tools)!;
    assert.equal(out.length, 2);
    assert.equal(out[0]!.type, "function");
    assert.equal(out[0]!.function.name, "a");
    assert.equal(out[1]!.function.name, "b");
    // Parameters passed through
    assert.ok(out[1]!.function.parameters);
  });
});
