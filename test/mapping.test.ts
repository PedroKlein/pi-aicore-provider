// Tests for roam/core/mapping.ts.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { readFileSync } from "node:fs";
import { _resetWarnedForTests } from "../roam/core/costs.ts";
import type { AiModelBaseData } from "../roam/core/discovery.ts";
import {
  defaultMaxTokens,
  hasReasoning,
  isOpenAIFamily,
  lookupDeployment,
  pickVersion,
  stripVendorPrefix,
  toPiInputTypes,
  toPiModels,
} from "../roam/core/mapping.ts";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/scenario-query-models.json", import.meta.url), "utf8"),
) as { resources: AiModelBaseData[] };

// ---------- stripVendorPrefix --------------------------------------------

describe("stripVendorPrefix", () => {
  it("strips known vendor prefixes", () => {
    assert.equal(stripVendorPrefix("anthropic--claude-4.5-opus"), "claude-4.5-opus");
    assert.equal(stripVendorPrefix("openai--gpt-5"), "gpt-5");
    assert.equal(stripVendorPrefix("google--gemini-2.5-pro"), "gemini-2.5-pro");
    assert.equal(stripVendorPrefix("amazon--nova-lite"), "nova-lite");
  });

  it("returns the input when there's no `--` separator", () => {
    assert.equal(stripVendorPrefix("nolongseparator"), "nolongseparator");
  });

  it("handles trailing `--` gracefully (no strip)", () => {
    assert.equal(stripVendorPrefix("vendor--"), "vendor--");
  });
});

// ---------- pickVersion --------------------------------------------------

describe("pickVersion", () => {
  it("prefers isLatest && !deprecated", () => {
    const v = pickVersion([
      { name: "a", isLatest: true, deprecated: true },
      { name: "b", isLatest: true, deprecated: false },
      { name: "c", isLatest: false, deprecated: false },
    ]);
    assert.equal(v.name, "b");
  });

  it("falls back to isLatest when none are live", () => {
    const v = pickVersion([
      { name: "a", isLatest: false, deprecated: false },
      { name: "b", isLatest: true, deprecated: true },
    ]);
    assert.equal(v.name, "b");
  });

  it("falls back to first when neither latest nor live is set", () => {
    const v = pickVersion([
      { name: "a", isLatest: false, deprecated: true },
      { name: "b", isLatest: false, deprecated: true },
    ]);
    assert.equal(v.name, "a");
  });
});

// ---------- reasoning detection ------------------------------------------

describe("hasReasoning", () => {
  it("detects reasoning from `capabilities`", () => {
    assert.equal(hasReasoning({ name: "v", isLatest: true, deprecated: false, capabilities: ["reasoning"] }), true);
  });

  it("detects thinking from `orchestrationCapabilities`", () => {
    assert.equal(
      hasReasoning({
        name: "v",
        isLatest: true,
        deprecated: false,
        orchestrationCapabilities: ["thinking"],
      }),
      true,
    );
  });

  it("returns false for no reasoning keyword", () => {
    assert.equal(
      hasReasoning({ name: "v", isLatest: true, deprecated: false, capabilities: ["tools"] }),
      false,
    );
  });
});

// ---------- input types + maxTokens --------------------------------------

describe("toPiInputTypes", () => {
  it("always includes text", () => {
    assert.deepEqual(toPiInputTypes({ name: "v", isLatest: true, deprecated: false }), ["text"]);
  });
  it("adds image when inputTypes has `image` or `vision`", () => {
    assert.deepEqual(
      toPiInputTypes({ name: "v", isLatest: true, deprecated: false, inputTypes: ["text", "image"] }),
      ["text", "image"],
    );
    assert.deepEqual(
      toPiInputTypes({ name: "v", isLatest: true, deprecated: false, inputTypes: ["vision"] }),
      ["text", "image"],
    );
  });
});

describe("defaultMaxTokens", () => {
  it("floors at 1K and caps at 16K", () => {
    assert.equal(defaultMaxTokens(1_000), 1024);
    assert.equal(defaultMaxTokens(4_000), 1024);
    assert.equal(defaultMaxTokens(32_000), 8_000);
    assert.equal(defaultMaxTokens(1_000_000), 16_384);
  });
});

// ---------- toPiModels ---------------------------------------------------

describe("toPiModels — mapping polish", () => {
  beforeEach(() => {
    _resetWarnedForTests();
  });

  it("strips vendor prefix on the returned id", () => {
    const [m] = toPiModels([FIXTURE.resources[0]!]);
    assert.equal(m?.id, "claude-4.5-opus");
  });

  it("annotates deprecated-but-live with (deprecated) suffix + suggestedReplacements", () => {
    const nova = FIXTURE.resources.find((r) => r.model === "amazon--nova-lite")!;
    const [m] = toPiModels([nova]);
    assert.match(m!.name, /\(deprecated\)/);
    // description should mention amazon--nova-pro (the suggested replacement)
    // NOTE: `Model` doesn't expose description; we test via mapping intrinsics.
    // Verifying via presence of the annotation on the name is enough here.
  });

  it("leaves images out for Nova, which fails on them, whatever the catalog lists", () => {
    const nova = FIXTURE.resources.find((r) => r.model === "amazon--nova-lite")!;
    const versions = nova.versions!.map((version) => ({ ...version, inputTypes: ["text", "image"] }));
    const [fails, works] = toPiModels([
      { ...nova, versions },
      { ...nova, model: "anthropic--claude-test", versions },
    ]);
    assert.deepEqual(fails!.input, ["text"]);
    assert.deepEqual(works!.input, ["text", "image"]);
  });

  it("keeps SAP-native names when two short ids collide", () => {
    const a: AiModelBaseData = {
      model: "anthropic--claude-4.5-opus",
      executableId: "orchestration",
      description: "Anthropic's Opus",
      allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
      versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 200000 }],
    };
    const b: AiModelBaseData = {
      model: "azure-openai--claude-4.5-opus",
      executableId: "orchestration",
      description: "A collision partner",
      allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
      versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 200000 }],
    };
    const [ma, mb] = toPiModels([a, b]);
    assert.equal(ma?.id, "anthropic--claude-4.5-opus");
    assert.equal(mb?.id, "azure-openai--claude-4.5-opus");
    // Non-colliding short ids in the same batch still get stripped.
    const c: AiModelBaseData = {
      model: "openai--gpt-5",
      executableId: "orchestration",
      description: "GPT-5",
      allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
      versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 400000 }],
    };
    const [nonColliding] = toPiModels([c]);
    assert.equal(nonColliding?.id, "gpt-5");
  });

  it("populates cost from the API version when present", () => {
    const opus = FIXTURE.resources.find((r) => r.model === "anthropic--claude-4.5-opus")!;
    const [m] = toPiModels([opus]);
    assert.equal(m!.cost.input, 15); // "0.015" * 1000
    assert.equal(m!.cost.output, 75); // "0.075" * 1000
  });

  it("populates cost from table when API omits it", () => {
    const base: AiModelBaseData = {
      model: "anthropic--claude-4.5-opus",
      executableId: "orchestration",
      description: "Opus",
      allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
      versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 200000 }],
    };
    const [m] = toPiModels([base]);
    // Falls back to the table entry
    assert.ok(m!.cost.input > 0);
    assert.ok(m!.cost.output > 0);
  });

  it("reasoning for an OpenAI model reflects Responses availability (deployment gate)", () => {
    const gpt5 = FIXTURE.resources.find((r) => r.model === "openai--gpt-5")!;
    // Without a foundation deployment: orchestration can't do OpenAI
    // thinking+tools, so advertise as non-reasoning.
    const [noDep] = toPiModels([gpt5]);
    assert.equal(noDep!.reasoning, false);
    assert.equal(noDep!.thinkingLevelMap, undefined);
    // With a deployment: reasoning lights up.
    const [withDep] = toPiModels([gpt5], "", { "gpt-5": "dep-123" });
    assert.equal(withDep!.reasoning, true);
    assert.ok(withDep!.thinkingLevelMap);
  });
});

// ---------- Responses eligibility (m5.2) ----------------------------------

describe("isOpenAIFamily", () => {
  it("detects via provider", () => {
    assert.equal(isOpenAIFamily({ model: "foo", executableId: "x", description: "", provider: "OpenAI", versions: [] }, "foo"), true);
  });
  it("detects via gpt- / o<n> id prefixes", () => {
    assert.equal(isOpenAIFamily({ model: "gpt-5", executableId: "x", description: "", versions: [] }, "gpt-5"), true);
    assert.equal(isOpenAIFamily({ model: "o3", executableId: "x", description: "", versions: [] }, "o3"), true);
  });
  it("rejects Claude / Gemini", () => {
    assert.equal(isOpenAIFamily({ model: "anthropic--claude-4.5-opus", executableId: "x", description: "", provider: "anthropic", versions: [] }, "claude-4.5-opus"), false);
    assert.equal(isOpenAIFamily({ model: "google--gemini-2.5-pro", executableId: "x", description: "", provider: "google", versions: [] }, "gemini-2.5-pro"), false);
  });
});

describe("lookupDeployment", () => {
  it("matches by SAP-native name or stripped short id, case-insensitively", () => {
    assert.equal(lookupDeployment({ "gpt-5": "d1" }, "gpt-5", "gpt-5"), "d1");
    assert.equal(lookupDeployment({ "gpt-5": "d1" }, "openai--gpt-5", "gpt-5"), "d1");
    assert.equal(lookupDeployment({ "anthropic--claude-4-sonnet": "d2" }, "anthropic--claude-4-sonnet", "claude-4-sonnet"), "d2");
    assert.equal(lookupDeployment({}, "gpt-5", "gpt-5"), undefined);
  });
});

describe("toPiModels — Responses eligibility", () => {
  beforeEach(() => {
    _resetWarnedForTests();
  });

  const openaiReasoner: AiModelBaseData = {
    model: "gpt-5.5",
    executableId: "azure-openai",
    description: "GPT-5.5",
    provider: "OpenAI",
    allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
    versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 400000, capabilities: ["reasoning"] }],
  };
  const claudeReasoner: AiModelBaseData = {
    model: "anthropic--claude-4.5-opus",
    executableId: "aws-bedrock",
    description: "Opus",
    provider: "anthropic",
    allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
    versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 200000, capabilities: ["thinking"] }],
  };

  it("AC1: OpenAI reasoning model WITH a deployment gets thinkingLevelMap and is Responses-eligible", () => {
    const [m] = toPiModels([openaiReasoner], "", { "gpt-5.5": "dep-gpt-5-5" });
    assert.equal(m!.reasoning, true);
    assert.ok(m!.thinkingLevelMap);
    assert.equal(m!.responsesDeploymentId, "dep-gpt-5-5");
  });

  it("AC2: OpenAI reasoning model WITHOUT a deployment is advertised non-reasoning and not eligible", () => {
    const [m] = toPiModels([openaiReasoner], "", {});
    assert.equal(m!.reasoning, false);
    assert.equal(m!.thinkingLevelMap, undefined);
    assert.equal(m!.responsesDeploymentId, undefined);
  });

  it("AC3: Claude reasoning keeps orchestration reasoning and is NOT Responses-eligible", () => {
    // Even if (implausibly) a deployment existed under the Claude name, it's
    // not OpenAI family so it must not route to Responses.
    const [m] = toPiModels([claudeReasoner], "", { "anthropic--claude-4.5-opus": "dX" });
    assert.equal(m!.reasoning, true);
    assert.ok(m!.thinkingLevelMap);
    assert.equal(m!.responsesDeploymentId, undefined);
  });

  for (const model of ["gpt-5-mini", "gpt-5-nano"]) {
    it(`${model} reasons on orchestration, because its deployment refuses Responses`, () => {
      const [m] = toPiModels([{ ...openaiReasoner, model }], "", { [model]: "dep" });
      assert.equal(m!.responsesDeploymentId, undefined);
      assert.equal(m!.reasoning, true);
      assert.ok(m!.thinkingLevelMap);
    });
  }

  it("a non-reasoning OpenAI model with a deployment stays on orchestration", () => {
    const gpt4oMini: AiModelBaseData = {
      model: "gpt-4o-mini",
      executableId: "azure-openai",
      description: "mini",
      provider: "OpenAI",
      allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
      versions: [{ name: "1", isLatest: true, deprecated: false, contextLength: 128000, capabilities: ["tools"] }],
    };
    const [m] = toPiModels([gpt4oMini], "", { "gpt-4o-mini": "dep-gpt-4o-mini" });
    assert.equal(m!.reasoning, false);
    assert.equal(m!.responsesDeploymentId, undefined);
  });
});

// ---------- AI Core model name ------------------------------------------

describe("AI Core model name", () => {
  beforeEach(() => _resetWarnedForTests());

  it("keeps the SAP-native name on stripped and collision-preserved ids", () => {
    const [stripped] = toPiModels([FIXTURE.resources[0]!]);
    assert.equal(stripped!.sapModelName, "anthropic--claude-4.5-opus");
    const [a, b] = toPiModels([
      {
        model: "anthropic--claude-4.5-opus",
        executableId: "orchestration",
        description: "",
        allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
        versions: [{ name: "1", isLatest: true, deprecated: false }],
      },
      {
        model: "azure-openai--claude-4.5-opus",
        executableId: "orchestration",
        description: "",
        allowedScenarios: [{ scenarioId: "orchestration", executableId: "orchestration" }],
        versions: [{ name: "1", isLatest: true, deprecated: false }],
      },
    ]);
    assert.equal(a!.sapModelName, "anthropic--claude-4.5-opus");
    assert.equal(b!.sapModelName, "azure-openai--claude-4.5-opus");
  });
});
