# Architecture

One-page tour of `pi-aicore-provider`. Complements [`README.md`](./README.md).

## Data flow

`core/` is `roam/core/`: the code that the pi extension, the omp extension and the Pi Roam plugin share. It is in the
plugin's folder so that the folder works on its own.

```
                  ┌───────────────────────────────────────┐
                  │  pi extension factory (src/index.ts)  │
                  └───────────────────────────────────────┘
                                    │
        ┌──────────── activation ───┴──────── session ────────┐
        │                                                     │
        ▼                                                     ▼
┌──────────────────┐                             ┌───────────────────────┐
│  discoverModels  │───(1)──▶ ScenarioApi        │  streamSimple /       │
│ core/discovery   │         scenarioQueryModels │  stream (per turn)    │
└──────────────────┘         (foundation-models) │  core/{stream,        │
        │                                         │       non-stream}.ts │
        │  (2) filter+map                         └───────────────────────┘
        ▼                                                     │
┌──────────────────┐                                          │
│ toPiModels       │                                          ▼
│ core/mapping.ts  │─────────────────────▶ pi Model registry
└──────────────────┘                                          │
                                                              ▼
                                                    ┌───────────────────┐
                                                    │ OrchestrationClient│
                                                    │  chatCompletion() │
                                                    │  stream()         │
                                                    └───────────────────┘
```

1. Discovery is dynamic — no hardcoded model list. Runs at activation
   (bake-in for `pi --list-models`) and again via pi's `fetchModels`
   callback when credentials rotate. It also fetches the RUNNING
   foundation-models **deployment map** (model name → deployment id) used
   to route OpenAI reasoning turns to the Responses API.
2. Filter drops retired versions and models not exposed via the
   `orchestration` scenario. Mapping produces pi `Model` records with
   cost/context/reasoning derived from the API response.

## Two chat paths

```
              per turn: chooseRoute(model)
                     │
   ┌─────────────────┼──────────────────────────────┐
   │                 │                               │
   ▼                 ▼                               ▼
 OpenAI reasoning   Claude / Gemini /                non-streaming
 + foundation dep   OpenAI-no-deployment             model or downgrade
                    │                               │
   │                ▼                               ▼
   ▼          orchestration SSE                orchestration
 /v1/responses  (core/stream.ts)               non-stream
 (core/responses-stream.ts →                   (core/non-stream.ts)
  pi-ai processResponsesStream)
```

Foundation deployments take precedence for OpenAI reasoning models. This is
the only path for OpenAI thinking+tools and avoids orchestration runtimes that
lag behind the catalog. Everything else stays on orchestration.

## Module map

| File | Responsibility |
|------|---------------|
| `src/index.ts`      | Extension factory. Registers the pi provider, wires the `message_end` overflow normalizer and the `session_start` banner. |
| `roam/core/config.ts`     | Load a BTP service key from any of the four sources (credential/env/file/legacy). Zero SDK deps — the key is passed to `AiCoreClient` for HTTP calls. |
| `roam/core/http.ts`       | Zero-dep REST + SSE client for `${AI_API_URL}/v2/…`. Handles OAuth2 client-credentials tokens (in-memory cache, one fetch for concurrent callers), `AI-Resource-Group` header, orchestration deployment-id resolution, and a small SSE decoder. `requestClient` builds one request's client: from the service key, or from a token, API address and deployment a host (Pi Roam's server) resolved. |
| `roam/`             | The Pi Roam plugin `pedroklein.aicore`: a model provider kind, its sign-in flow (service key, resource group picker), the key in Secrets, one token and deployment per group on the server, and the streams above on each session's worker. |
| `roam/core/orchestration.ts` | Pure wire-format helpers: builds the completion `POST` body from an `OrchestrationModuleConfig` + messages/history, and provides accessor helpers (`getContent`, `getToolCalls`, `getDeltaContent`, …) over the raw response shape. |
| `roam/core/auth.ts`       | pi `ApiKeyAuth.login` + `.resolve`. Accepts JSON blob or path; requires an explicit AI-Resource-Group; validates by calling `scenarioQueryModels`; retries on wrong-RG. Injectable prover for tests. |
| `roam/core/discovery.ts`  | `scenarioQueryModels('foundation-models', ...)` **plus** `GET /v2/lm/deployments?status=RUNNING` → the foundation deployment map. Versioned cache under `${XDG_CACHE_HOME:-~/.cache}/pi-sap-ai-core/models-<rg>-<tenant>.json`. 24h TTL, atomic write, background refresh with unhandled-rejection guard, stale-fallback on API failure. A deployments-fetch failure degrades to an empty map (models still discovered). |
| `roam/core/mapping.ts`    | `AiModelBaseData` → pi `Model`. Vendor-prefix strip with collision handling; version pick; deprecation annotation; cost lookup; reasoning detection. Each model stores `sapModelName` and, for OpenAI reasoning models with a running foundation deployment, `responsesDeploymentId`, so Pi's persisted model store is self-contained. OpenAI reasoning models without a deployment are shown non-reasoning. |
| `roam/core/responses.ts`  | Pure Responses wire helpers: request builder + non-stream `output[]` parser (reasoning/function_call/message/usage) + `responsesPath()`. Non-stream parser is a tested fallback; production uses streaming. |
| `roam/core/responses-stream.ts` | The Responses streamer. Assembles params (SAP wire model name, `store:false`, reasoning + `include:[reasoning.encrypted_content]`) via **pi-ai's own** `convertResponsesMessages`/`convertResponsesTools`, POSTs to the foundation deployment, and drives pi-ai's `processResponsesStream` over our zero-dep SSE iterator. `chooseRoute` in `stream.ts` sends foundation-routed OpenAI models here. |
| `roam/core/costs.ts`      | Parse the API's `[{inputCost}, {outputCost}]` cost array (USD/1K → USD/M via ×1000). Fallback table of 15 common models. Warn-once for unknown models. |
| `roam/core/messages.ts`   | pi `Context.messages` ↔ orchestration `ChatMessage[]`. Splits history from trailing user turn. Wraps thinking as `reasoning_content` with its signature, tool calls as `tool_calls`. Sanitizes unpaired UTF-16 surrogates. |
| `roam/core/prompt-cache.ts` | `cache_control` markers for Claude on orchestration (system, last tool, newest user or tool message), and token counts: orchestration leaves cached tokens out of `prompt_tokens` for Claude and includes them for other models. |
| `roam/core/non-stream.ts` | `chatCompletion()` → synthetic pi events (start → thinking → text → toolcall → done). Used in M2, still the fallback when streaming is disabled or downgraded. |
| `roam/core/stream.ts`     | `client.stream()` iteration with per-block accumulators (text/thinking/toolcall by index). Per-process downgrade on "stream not supported". `chooseRoute` picks Responses (OpenAI+reasoning+deployment+thinking-on) vs orchestration streaming vs non-streaming. |
| `roam/core/reasoning.ts`  | Uniform `reasoning_effort` across families (SAP orchestration handles the per-provider translation). Bumps `max_tokens` to a 16K floor when reasoning is on so Claude thinking has budget room. |
| `roam/core/errors.ts`     | `classifyError` (overflow/auth/rate-limit/other) + `maybeNormalizeOverflowMessage` — rewrites SAP-side overflow errors so they start with `context_length_exceeded:` for pi's auto-compact path. |
| `roam/core/log.ts`        | Opt-in file logger keyed on `PI_SAP_AICORE_DEBUG_LOG`. Never throws. |

## Cache lifecycle

```
   fresh (<24h)   stale (≥24h)     miss
        │              │            │
        │              │            ├─ forceRefresh=1 ┐
        ▼              ▼            ▼                  ▼
    return         return         fetch API         fetch API
    cache          cache          save cache        save cache
    (skip)      + background      (throw if         (fall back
                   refresh         cache absent      to stale cache
                   fire-forget)    AND fetch fails) if present)
```

- Envelope: `{ savedAt: number, source: string, resourceGroup: string,
  models: AiModelBaseData[], deployments?: DeploymentMap }` — never a bare
  array so we can version the schema. `deployments` (model name →
  foundation deployment id) is optional so pre-Responses caches still load.
- Atomic write: temp file + rename. A failed rename leaves the previous
  cache intact. Verified by a fault-injection test.
- Background refresh promise is wrapped so unhandled rejections never
  surface. Test guards against a regression here.

## Capability → pi field mapping

| API field on `AiModelVersion`               | pi `Model` field / behaviour |
|--------------------------------------------|-------------------------------|
| `contextLength`                             | `contextWindow`; `maxTokens = min(16K, max(1K, ctxWindow/4))` |
| `inputTypes` (`text`, `image`, `vision`)    | `input: ("text"|"image")[]` |
| `capabilities` / `orchestrationCapabilities` containing `reasoning`/`thinking`/`extended-thinking`/`chain-of-thought` | `reasoning: true` and `thinkingLevelMap: REASONING_LEVEL_MAP` — **except** OpenAI models, which get this only when a foundation deployment exists (else `reasoning: false`) |
| `cost: [{inputCost}, {outputCost}, {inputCacheReadCost}, {inputCacheWriteCost}]` | `cost.{input,output,cacheRead,cacheWrite}` = value × 1000; entries whose `tierDescription` says "Greater than Nk tokens" go to `cost.tiers` |
| `deprecated && retirementDate < now`        | dropped (retired) |
| `deprecated && retirementDate ≥ now`        | kept, `name` gains ` (deprecated)`, `suggestedReplacements` inlined |
| `streamingSupported === false`              | routed to non-streaming path |
| `allowedScenarios` includes `orchestration` | model is exposed at all |

## Reasoning across families

Discovered live: SAP AI Core orchestration accepts a **uniform**
`reasoning_effort: "low" | "medium" | "high"` on
`promptTemplating.model.params` and translates it per-provider under the
hood. No per-family branching in our code.

Constraints found in smoke:

- **Claude** thinking mode requires `max_tokens > thinking.budget_tokens`.
  Effort levels auto-select a budget; empirical floor of 16K works for
  `high`. `REASONING_MAX_TOKENS_FLOOR` boosts `max_tokens` when reasoning
  is on.
- **OpenAI** consumes reasoning internally on orchestration — no
  user-visible reasoning is returned, **and thinking+tools is rejected**
  (`Function tools with reasoning_effort are not supported … use
  /v1/responses instead`). So OpenAI thinking-on turns route to the
  **Responses API** path instead (see below), where reasoning summaries
  *do* stream and reasoning is preserved across tool calls.
- **Gemini** returns `reasoning_content` as user-visible text.

pi's `ThinkingLevel` (`minimal|low|medium|high|xhigh|max`) maps to SAP
effort as: `minimal|low → low`, `medium → medium`, `high|xhigh|max → high`.
No SAP tier is higher than `high`.

## Auth flow

```
┌────────────────────────────────────────────────────────────────┐
│  /login sap-ai-core                                            │
│      │                                                         │
│      ├─ prompt(secret, "paste JSON or file path")   ×3 retries │
│      ├─ parsePastedKey → BtpServiceKey                         │
│      ├─ proveKey(key, rg=default)                              │
│      │      │                                                  │
│      │      ├─ transformServiceBindingToDestination            │
│      │      ├─ scenarioQueryModels('foundation-models',{rg})   │
│      │      └─ ok? / auth-fail? / no-rg?                       │
│      │                                                         │
│      ├─ if no-rg: prompt(text, "pick RG") → retry once         │
│      ├─ if auth: throw with redacted message                   │
│      └─ persist credential { type:"api_key", key:JSON,         │
│                              env:{ RG } }                      │
└────────────────────────────────────────────────────────────────┘
```

Zero env mutation. The credential is the full JSON blob so
forward-compat SDK changes still work.

## Streaming state machine

Per turn, the streaming path (`roam/core/stream.ts`) maintains three
accumulators:

```
State per turn:
  textIndex:      number | undefined   — one open text block at a time
  thinkingIndex:  number | undefined   — thinking closes when text starts
  toolAcc:        Map<index, {
                    id, name, argsJson, emittedStart, piIndex
                  }>
                    — one accumulator per streaming tool call index
```

Every incoming chunk:
1. `getDeltaReasoningContent()` → append to thinkingIndex block
2. `getDeltaContent()`           → close thinking, append to textIndex
3. `getDeltaToolCalls()`         → close text, accumulate JSON per index,
                                    emit start on first (id, name)
4. `signal.aborted` at any point → emit `stopReason='aborted'` and stop

On stream close, all still-open blocks are emitted with `_end` events
and `usage` + `finishReason` are read from the final response.

## Responses API path (OpenAI foundation deployments)

Full design + tenant-verified facts: [`docs/responses-api.md`](./docs/responses-api.md).

- **Routing** (`chooseRoute`, `roam/core/stream.ts`): a turn goes to
  `/v1/responses` iff the model is OpenAI-family, reasoning-capable, and has
  `responsesDeploymentId`. All other turns keep the orchestration path, as do
  GPT-5 Mini and GPT-5 Nano, which AI Core refuses on `/v1/responses`.
- **Endpoint**:
  `POST /v2/inference/deployments/{foundationDeploymentId}/v1/responses`
  (vs orchestration's `.../v2/completion`).
- **Stateless replay**: `store:false`. pi drives full history each turn;
  reasoning continuity rides on the `encrypted_content` stashed in
  `ThinkingContent.thinkingSignature` (the whole reasoning item as JSON) and
  replayed as an input item. Tool-call ids are encoded `call_id|fc_itemId`
  for reasoning↔call pairing.
- **Reuse**: message/tool conversion and SSE parsing are pi-ai's own
  `convertResponsesMessages` / `convertResponsesTools` /
  `processResponsesStream` (public `@earendil-works/pi-ai/api/*` subpath),
  fed by our zero-dep `AiCoreClient.postStream`. This inherits pi's handling
  of Azure quirks (e.g. `encrypted_content` omitted from `output_item.done`
  and backfilled from the terminal `response.completed`).
- **Accepted tradeoff**: Responses turns cannot use SAP's orchestration-only
  modules (content filtering, PII masking, grounding, translation). Today
  this provider enables **none** of those modules on either path (the
  orchestration body sends only `prompt_templating`), so this is not a
  data-handling regression — only a note that if those modules are adopted
  later they won't cover foundation-routed OpenAI turns. Claude/Gemini and
  OpenAI models without a reasoning foundation deployment keep orchestration.

## Follow-ups

- msw-based HTTP-mocked tests for streaming SSE (M4.2 skipped in favor
  of DI-based tests; live smoke covers the streaming path today)
- 1M-context Claude variants (`claude-opus-4.6-1m` etc.) — deferred to
  a later version
- Multi-RG credential support in a single session
- Adaptive thinking for Claude 4.5+ (`thinking.type: 'adaptive'` +
  `output_config.effort`) — currently we always send `reasoning_effort`
