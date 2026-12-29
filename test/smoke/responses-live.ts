// Live smoke for the Responses API path — exercises the REAL provider code
// (discovery → mapping → Responses route → streamResponses) against the
// tenant. Not part of `npm test` (needs network + credentials).
//
// Run with AI_CORE_CLIENT_ID, AI_CORE_CLIENT_SECRET, AI_CORE_AUTH_URL and
// AI_CORE_ENDPOINT set:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning \
//     test/smoke/responses-live.ts [modelId]

import { normalizeContext, type Context, type Model } from "@earendil-works/pi-ai";
import type { BtpServiceKey } from "../../roam/core/config.ts";
import { discoverModels } from "../../roam/core/discovery.ts";
import { toPiModels, SAP_AI_CORE_API } from "../../roam/core/mapping.ts";
import { streamResponses } from "../../roam/core/responses-stream.ts";

function keyFromEnv(): BtpServiceKey {
  const need = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`missing env ${k}`);
    return v;
  };
  return {
    clientid: need("AI_CORE_CLIENT_ID"),
    clientsecret: need("AI_CORE_CLIENT_SECRET"),
    url: need("AI_CORE_AUTH_URL"),
    serviceurls: { AI_API_URL: need("AI_CORE_ENDPOINT") },
  };
}

const CALC_TOOL = {
  name: "calc",
  description: "Multiply two integers",
  parameters: {
    type: "object",
    properties: { a: { type: "integer" }, b: { type: "integer" } },
    required: ["a", "b"],
    additionalProperties: false,
  },
} as any;

async function drive(model: Model<typeof SAP_AI_CORE_API>, context: Context, options: any) {
  const stream = streamResponses(model, normalizeContext(context), options);
  const events: string[] = [];
  let thinking = "";
  let text = "";
  const toolCalls: any[] = [];
  let final: any;
  for await (const evt of stream as any) {
    events.push(evt.type);
    if (evt.type === "thinking_delta") thinking += evt.delta;
    if (evt.type === "text_delta") text += evt.delta;
    if (evt.type === "toolcall_end") toolCalls.push(evt.toolCall);
    if (evt.type === "done") final = evt.message;
    if (evt.type === "error") final = evt.error;
  }
  return { events, thinking, text, toolCalls, final };
}

async function main() {
  const modelId = process.argv[2] ?? "gpt-5";
  const rg = process.env.AI_CORE_RESOURCE_GROUP ?? "default";
  const key = keyFromEnv();
  const apiKey = JSON.stringify(key);
  const options = { reasoning: "high", apiKey, env: { PI_SAP_AICORE_RESOURCE_GROUP: rg }, maxTokens: 4000 };

  console.log(`== Live Responses smoke: model=${modelId} rg=${rg} ==`);

  // Real discovery → mapping.
  const discovery = await discoverModels({ key, resourceGroup: rg, forceRefresh: true });
  const models = toPiModels(discovery.models, key.serviceurls.AI_API_URL, discovery.deployments);
  const model = models.find((m) => m.id === modelId);
  if (!model) throw new Error(`model ${modelId} not found among ${models.length} models`);
  const dep = model.responsesDeploymentId;
  console.log(`  reasoning=${model.reasoning} responsesDeployment=${dep}`);
  if (!dep) throw new Error(`${modelId} is not Responses-eligible (no foundation deployment)`);

  // ---- Turn 1: expect thinking + a tool call ----
  const turn1: Context = {
    messages: [{ role: "user", content: "What is 17 * 23? You must use the calc tool, then give the answer.", timestamp: Date.now() }],
    tools: [CALC_TOOL],
    systemPrompt: "You are concise.",
  } as unknown as Context;

  const r1 = await drive(model, turn1, options);
  console.log(`\n── Turn 1 ──`);
  console.log(`  events: ${r1.events.join(" ")}`);
  console.log(`  thinking(${r1.thinking.length} chars): ${r1.thinking.slice(0, 120).replace(/\n/g, " ")}…`);
  console.log(`  toolCalls: ${r1.toolCalls.map((t) => `${t.name}(${JSON.stringify(t.arguments)}) id=${t.id}`).join(", ")}`);
  console.log(`  stopReason: ${r1.final?.stopReason}  usage: in=${r1.final?.usage?.input} out=${r1.final?.usage?.output} reasoning=${r1.final?.usage?.reasoning}`);
  if (r1.final?.stopReason === "error") throw new Error(`turn 1 error: ${r1.final.errorMessage}`);
  if (r1.toolCalls.length === 0) throw new Error("turn 1 produced no tool call");

  const tc = r1.toolCalls[0];
  const args = tc.arguments as { a: number; b: number };
  const result = String(args.a * args.b);

  // ---- Turn 2: echo assistant turn (with preserved reasoning) + tool result ----
  const turn2: Context = {
    messages: [
      turn1.messages[0]!,
      // The assistant message from turn 1 (reasoning + tool call), verbatim —
      // this is what pi replays each turn. thinkingSignature carries the
      // encrypted reasoning.
      { ...r1.final, role: "assistant" },
      { role: "toolResult", toolCallId: tc.id, toolName: tc.name, content: [{ type: "text", text: result }], isError: false, timestamp: Date.now() },
    ],
    tools: [CALC_TOOL],
    systemPrompt: "You are concise.",
  } as unknown as Context;

  const r2 = await drive(model, turn2, options);
  console.log(`\n── Turn 2 (tool result = ${result}) ──`);
  console.log(`  events: ${r2.events.join(" ")}`);
  console.log(`  FINAL TEXT: ${JSON.stringify(r2.text)}`);
  console.log(`  stopReason: ${r2.final?.stopReason}`);
  if (r2.final?.stopReason === "error") throw new Error(`turn 2 error: ${r2.final.errorMessage}`);
  if (!r2.text.includes("391")) throw new Error(`turn 2 final answer missing 391: ${r2.text}`);

  console.log(`\n✅ SMOKE PASS: ${modelId} did thinking + tools + tool-result round-trip via /v1/responses (streaming).`);
}

main().catch((err) => {
  console.error(`\n❌ SMOKE FAIL: ${err?.message ?? err}`);
  process.exit(1);
});
