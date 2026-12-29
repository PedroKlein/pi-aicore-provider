// Tests for the stream router decision (roam/core/stream.ts chooseRoute).
// Verifies OpenAI models with a foundation deployment use the Responses path
// while everything else stays on orchestration.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import type { AiModelBaseData } from "../roam/core/discovery.ts";
import { toPiModels, SAP_AI_CORE_API } from "../roam/core/mapping.ts";
import { chooseRoute, _resetStreamDowngradesForTests } from "../roam/core/stream.ts";
import type { Model } from "@earendil-works/pi-ai";

const OPENAI_REASONER: AiModelBaseData = {
  model: "gpt-5.5",
  executableId: "azure-openai",
  description: "GPT-5.5",
  provider: "OpenAI",
  allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
  versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 400_000, capabilities: ["reasoning"], streamingSupported: true }],
};

function mapWith(deployments: Record<string, string>): Model<typeof SAP_AI_CORE_API> {
  const [m] = toPiModels([OPENAI_REASONER], "https://x", deployments);
  return m!;
}

describe("chooseRoute", () => {
  beforeEach(() => {
    _resetStreamDowngradesForTests();
  });

  it("OpenAI model with a foundation deployment → responses", () => {
    const model = mapWith({ "gpt-5.5": "dep-gpt-5-5" });
    assert.equal(chooseRoute(model), "responses");
  });

  it("keeps the foundation route after Pi restores the model from JSON", () => {
    const model = JSON.parse(JSON.stringify(mapWith({ "gpt-5.5": "dep-gpt-5-5" })));
    assert.equal(chooseRoute(model), "responses");
  });

  it("keeps non-reasoning OpenAI deployments on orchestration because Responses rejects them", () => {
    const [model] = toPiModels(
      [{ ...OPENAI_REASONER, model: "gpt-4o-mini", versions: [{ ...OPENAI_REASONER.versions[0]!, capabilities: [] }] }],
      "https://x",
      { "gpt-4o-mini": "dep-mini" },
    );
    assert.equal(chooseRoute(model!), "stream");
  });

  it("reasoning-capable model WITHOUT a deployment → orchestration (never responses)", () => {
    // No deployment ⇒ not Responses-eligible ⇒ mapping advertised it non-reasoning.
    const model = mapWith({});
    assert.equal(chooseRoute(model), "stream");
  });

  it("non-streaming orchestration model → nonstream", () => {
    const model = { ...mapWith({}), streamingSupported: false } as any;
    assert.equal(chooseRoute(model), "nonstream");
  });
});
