// Enumerate azure-openai deployments on the current tenant. If there's one
// per OpenAI model, we can route those requests to /v1/responses directly.

import { readFileSync } from "node:fs";
import { AiCoreClient } from "../roam/core/http.ts";
import { parseServiceKey } from "../roam/core/config.ts";

const raw = readFileSync(
  process.env.PI_SAP_AICORE_KEY_FILE ??
    `${process.env.HOME}/.config/sap/ai-core/default.json`,
  "utf8",
);
const key = parseServiceKey(raw);
const rg = process.env.PI_SAP_AICORE_RESOURCE_GROUP ?? "default";
const client = new AiCoreClient(key);

// Cast — get() returns unknown; we know the shape.
interface Dep {
  id: string;
  status?: string;
  scenarioId?: string;
  executableId?: string;
  deploymentUrl?: string;
  details?: { resources?: { backend_details?: { model?: { name?: string } } } };
  configurationName?: string;
}

const r1 = await client.get<{ resources?: Dep[] }>(
  "lm/deployments",
  rg,
  { query: { scenarioId: "foundation-models", status: "RUNNING" } },
);
const list = r1.resources ?? [];
console.log(`foundation-models RUNNING deployments: ${list.length}`);
for (const d of list) {
  const model = d.details?.resources?.backend_details?.model?.name ?? "?";
  console.log(
    `  id=${d.id}  exec=${d.executableId ?? "?"}  model=${model}  cfg=${d.configurationName ?? ""}`,
  );
}
