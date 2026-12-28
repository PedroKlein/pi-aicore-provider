// Tests for roam/core/reasoning.ts + integration with buildOrchestrationConfig.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import { buildOrchestrationConfig } from "../roam/core/non-stream.ts";
import {
  REASONING_LEVEL_MAP,
  REASONING_MAX_TOKENS_FLOOR,
  buildReasoningParams,
  toReasoningEffort,
} from "../roam/core/reasoning.ts";

const TEST_MODEL: Model<typeof SAP_AI_CORE_API> = {
  id: "claude-4.5-sonnet",
  name: "Sonnet",
  api: SAP_AI_CORE_API as any,
  provider: "sap-ai-core",
  baseUrl: "",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4096,
};

describe("toReasoningEffort", () => {
  it("maps minimal/low → low, medium → medium, high → high", () => {
    assert.equal(toReasoningEffort("minimal"), "low");
    assert.equal(toReasoningEffort("low"), "low");
    assert.equal(toReasoningEffort("medium"), "medium");
    assert.equal(toReasoningEffort("high"), "high");
  });

  it("downgrades xhigh and max to high (no super-high effort in SAP orchestration)", () => {
    assert.equal(toReasoningEffort("xhigh"), "high");
    assert.equal(toReasoningEffort("max"), "high");
  });

  it("returns null when no level is passed", () => {
    assert.equal(toReasoningEffort(undefined), null);
  });
});

describe("REASONING_LEVEL_MAP", () => {
  it("has one entry per pi ThinkingLevel", () => {
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
    for (const l of levels) {
      assert.ok(l in REASONING_LEVEL_MAP, `missing ${l}`);
    }
  });

  it("values are subset of {low, medium, high, null}", () => {
    for (const v of Object.values(REASONING_LEVEL_MAP)) {
      assert.ok(v === null || v === "low" || v === "medium" || v === "high");
    }
  });
});

describe("buildReasoningParams", () => {
  it("returns {} when level is undefined", () => {
    assert.deepEqual(buildReasoningParams(undefined), {});
  });

  it("sets reasoning_effort + suggestedMinMaxTokens when level is set", () => {
    const p = buildReasoningParams("high");
    assert.equal(p.reasoning_effort, "high");
    assert.equal(p.suggestedMinMaxTokens, REASONING_MAX_TOKENS_FLOOR);
  });
});

describe("buildOrchestrationConfig — reasoning wiring", () => {
  it("passes reasoning_effort into the model params", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] }, { reasoning: "high" });
    assert.equal((cfg.promptTemplating.model as any).params.reasoning_effort, "high");
  });

  it("boosts max_tokens to at least the reasoning floor when reasoning is on", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] }, {
      reasoning: "high",
      maxTokens: 1024,
    });
    assert.equal(
      (cfg.promptTemplating.model as any).params.max_tokens,
      REASONING_MAX_TOKENS_FLOOR,
    );
  });

  it("preserves caller max_tokens when it already exceeds the floor", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] }, {
      reasoning: "high",
      maxTokens: 32_000,
    });
    assert.equal((cfg.promptTemplating.model as any).params.max_tokens, 32_000);
  });

  it("does not set reasoning_effort when reasoning is undefined", () => {
    const cfg = buildOrchestrationConfig(TEST_MODEL, { messages: [] });
    assert.equal((cfg.promptTemplating.model as any).params.reasoning_effort, undefined);
  });
});
