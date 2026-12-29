// Tests for roam/core/costs.ts.

import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import {
  _resetWarnedForTests,
  COST_TABLE,
  ZERO_COST,
  getCostFor,
  parseApiCost,
} from "../roam/core/costs.ts";

describe("parseApiCost", () => {
  it("converts USD/1K → USD/M for input+output", () => {
    const cost = parseApiCost([
      { inputCost: "0.00223" },
      { outputCost: "0.01087" },
    ]);
    assert.ok(cost);
    assert.equal(cost!.input.toFixed(4), "2.2300");
    assert.equal(cost!.output.toFixed(4), "10.8700");
    assert.equal(cost!.cacheRead, 0);
    assert.equal(cost!.cacheWrite, 0);
  });

  it("ignores tier metadata entries", () => {
    const cost = parseApiCost([
      { tier: "premium" },
      { inputCost: "0.001" },
      { outputCost: "0.003" },
      { tierDescription: "for enterprise" },
    ]);
    assert.equal(cost!.input, 1);
    assert.equal(cost!.output, 3);
  });

  it("returns undefined when neither input nor output cost is present", () => {
    assert.equal(parseApiCost([{ tier: "free" }]), undefined);
    assert.equal(parseApiCost([]), undefined);
    assert.equal(parseApiCost(undefined), undefined);
  });

  it("tolerates a numeric (rather than string) cost value", () => {
    const cost = parseApiCost([{ inputCost: 0.001 as any }, { outputCost: 0.003 as any }]);
    assert.equal(cost!.input, 1);
    assert.equal(cost!.output, 3);
  });

  it("recognizes cache costs when present", () => {
    const cost = parseApiCost([
      { inputCost: "0.001" },
      { outputCost: "0.003" },
      { inputCacheReadCost: "0.0001" },
      { inputCacheWriteCost: "0.00125" },
    ]);
    assert.equal(cost!.cacheRead, 0.1);
    assert.equal(cost!.cacheWrite, 1.25);
  });

  const upTo = { tier: "1", tierDescription: "Less than or equals to 272k tokens per request" };
  const above = { tier: "2", tierDescription: "Greater than 272k tokens per request" };
  const tiered = {
    input: 1,
    output: 4,
    cacheRead: 0,
    cacheWrite: 0,
    tiers: [{ inputTokensAbove: 272_000, input: 2, output: 6, cacheRead: 0, cacheWrite: 0 }],
  };

  it("keeps the price of each tier", () => {
    const cost = parseApiCost([
      { inputCost: "0.001", ...upTo },
      { outputCost: "0.004", ...upTo },
      { inputCost: "0.002", ...above },
      { outputCost: "0.006", ...above },
    ]);
    assert.deepEqual(cost, tiered);
  });

  it("reads tiers listed price by price", () => {
    const cost = parseApiCost([
      { inputCost: "0.001", ...upTo },
      { inputCost: "0.002", ...above },
      { outputCost: "0.004", ...upTo },
      { outputCost: "0.006", ...above },
    ]);
    assert.deepEqual(cost, tiered);
  });

  it("uses the first price when a tier's limit can't be read", () => {
    const cost = parseApiCost([
      { inputCost: "0.001", tier: "1" },
      { outputCost: "0.004", tier: "1" },
      { inputCost: "0.002", tier: "2" },
      { outputCost: "0.006", tier: "2" },
    ]);
    assert.deepEqual(cost, { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 });
  });
});

describe("getCostFor", () => {
  beforeEach(() => _resetWarnedForTests());

  it("prefers the API-provided cost", () => {
    const apiCost = { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 6 };
    const c = getCostFor("anthropic--claude-4.5-opus", apiCost);
    assert.deepEqual(c, apiCost);
  });

  it("falls back to the table when apiCost is undefined", () => {
    const c = getCostFor("anthropic--claude-4.5-opus", undefined);
    assert.equal(c.input, 15.0);
    assert.equal(c.output, 75.0);
  });

  it("returns zeros for unknown models and warns once", () => {
    const c = getCostFor("some--nonexistent-model", undefined);
    assert.deepEqual(c, ZERO_COST);
    // Second call must not fail.
    const c2 = getCostFor("some--nonexistent-model", undefined);
    assert.deepEqual(c2, ZERO_COST);
  });
});

describe("COST_TABLE — parity with fallback set", () => {
  it("has at least 15 entries", () => {
    assert.ok(Object.keys(COST_TABLE).length >= 15);
  });

  it("all entries have non-zero input+output", () => {
    for (const [name, cost] of Object.entries(COST_TABLE)) {
      assert.ok(cost.input > 0, `${name} input cost should be > 0`);
      assert.ok(cost.output > 0, `${name} output cost should be > 0`);
    }
  });
});
