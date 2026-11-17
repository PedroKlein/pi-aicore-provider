# OpenAI Responses API path — design

Status: **implemented; historical design note.** Current routing: OpenAI reasoning models with a running foundation deployment use Responses on every turn; see `ARCHITECTURE.md`.

## Problem

OpenAI reasoning models (gpt-5, gpt-5.5, …) cannot do **thinking + tools** through
the orchestration service. Verified error from
`POST /v2/inference/deployments/{orchDeployment}/v2/completion`:

```
400 - LLM Module: Function tools with reasoning_effort are not supported for
gpt-5.5 in /v1/chat/completions. Please use /v1/responses instead.
```

Orchestration harmonizes every family down to a chat-completions surface and has
**no knob** to switch OpenAI to the Responses API. pi always sends tools, so any
OpenAI reasoning turn 400s. This is an architectural ceiling of orchestration, not
a missing parameter.

## Verified facts

1. **Orchestration ceiling is real** — the 400 above, reproduced.
2. **Responses API works** — `POST /v2/inference/deployments/{foundationDeployment}/v1/responses`
   on the `gpt-5` foundation deployment returned **HTTP 200** with reasoning + tools:
   `output[]` held a `reasoning` item (with `encrypted_content`) **and** a
   `function_call` item.
3. **Stateless round-trip works** — `store:false` + echoing prior `output` items
   (reasoning + function_call) plus a `function_call_output` into the next `input`
   produced the final answer. No `previous_response_id`, no server state.
4. **Streaming works** — standard OpenAI Responses SSE schema, passed through by
   SAP verbatim (see event table below).
5. **Availability is sparse** — foundation-deployed OpenAI models in this RG:
   `gpt-5`, `gpt-4o-mini`. `gpt-5.5` is available **only** via orchestration model
   routing; it has no foundation deployment yet.
6. **Param quirk** — foundation gpt-5 rejects `max_tokens`; Responses uses
   `max_output_tokens`.

## Key enabler: pi already models this

`@earendil-works/pi-ai` `types.d.ts`:

- `ThinkingContent.thinkingSignature?: string` — doc: *"The opaque encrypted
  payload is stored in `thinkingSignature` so it can be passed back to the API for
  multi-turn continuity."*
- `ToolCall.thoughtSignature?`, `ToolCall.namespace?` — doc names the latter the
  *"OpenAI Responses namespace"*.

pi round-trips `AssistantMessage.content` (incl. `ThinkingContent`) back to the
provider each turn. So Responses `encrypted_content` → `thinkingSignature` →
replayed on the next turn. **Stateless reasoning-across-tools is natively
supported.**

## Design

### Routing rule (per turn)

```
route = Responses  iff  eligible(model) && thinkingRequested
        else Orchestration   (unchanged; no regression)
```

`eligible(model)` ⇔ all three:
1. reasoning-capable (`hasReasoning`), and
2. OpenAI family (Claude/Gemini thinking already works on orchestration), and
3. a running **foundation-models** deployment exists for it.

Thinking-off OpenAI turns keep going through orchestration. Only thinking-on turns
divert. Each turn re-serializes from pi's full `Context`, so switching endpoints
per turn is safe.

### Discovery (`discovery.ts`)

Add a second fetch alongside the existing catalog call:

```
GET /v2/lm/deployments?status=RUNNING
→ map: sapModelName → foundationDeploymentId   (scenarioId === "foundation-models")
```

Fold into the **same cache envelope** (already versioned). Same TTL / atomic write /
background refresh. Bump the envelope schema to carry the deployment map.

### Capability reflects reality (mapping.ts)

**Advertise `thinkingLevelMap` for an OpenAI model only when it has a foundation
deployment.**

- `gpt-5` (deployed) → reasoning-capable → thinking routes to Responses.
- `gpt-5.5` (orchestration-only today) → shown as **non-reasoning** → no thinking
  offered, no confusing 400. When a `gpt-5.5` foundation deployment is provisioned,
  it lights up automatically on next cache refresh — **zero code change**.

Store the deployment id in a side map keyed by pi id (same pattern as
`getSapModelName`/`currentReverseMap`). Add `getResponsesDeployment(piId)`.

### New modules

- **`responses.ts`** — mirror of `orchestration.ts`:
  - Request builder: `{ model, input[], tools[], reasoning:{effort,summary:"auto"},
    include:["reasoning.encrypted_content"], store:false, max_output_tokens, stream }`.
    Tools use the flattened Responses shape `{type:"function", name, parameters}`.
  - Non-stream parser: `output[]` → reasoning (→ThinkingContent + thinkingSignature),
    function_call (→ToolCall), message (→text). Usage from top-level `usage`.
  - Stream accessors over the SSE event schema below.
- **`messages.ts`** — a Responses serializer: pi `ThinkingContent.thinkingSignature`
  → reasoning item `encrypted_content`; tool calls → `function_call` +
  `function_call_output` items; user/assistant → `input[]` roles.
- **`responses-stream.ts`** (or extend `stream.ts`) — SSE parser for the schema below.

### Streaming SSE schema (verified)

| SSE `type` | Action |
|---|---|
| `response.created`, `response.in_progress` | emit start |
| `response.output_item.added` | inspect `item.type`: open thinking / toolcall / text block |
| `response.reasoning_summary_part.added` | begin thinking summary part |
| `response.reasoning_summary_text.delta` | thinking_delta (visible summary; requires `reasoning.summary:"auto"`) |
| `response.reasoning_summary_text.done` / `..part.done` | thinking part end |
| `response.output_item.done` (reasoning item) | read `encrypted_content` → `thinkingSignature`; thinking_end |
| `response.function_call_arguments.delta` | toolcall args delta (per `item_id`/`output_index`) |
| `response.function_call_arguments.done` | toolcall args end (final `arguments`) |
| `response.output_text.delta` / `.done` | text_start/delta/end (final-answer turn) |
| `response.completed` | done; usage from `response.usage` |
| `[DONE]` | terminate |

Per-item accumulators keyed by `output_index` (like the orchestration tool-call
accumulators today).

### Routing wiring (stream.ts dispatch)

`streamSimple`/`stream` gain a cheap branch before the orchestration path:
`eligible(model) && thinkingRequested` → hand to the Responses streamer targeting
`/v2/inference/deployments/{foundationDeploymentId}/v1/responses`.

## Accepted tradeoffs (documented)

- **Orchestration modules unavailable on Responses turns** — content filtering,
  PII masking, grounding, translation, and fallback are orchestration-only
  features. **Important:** this provider does not enable any of those modules on
  *either* path today — the orchestration request body sends only
  `prompt_templating` (see `orchestration.ts`; the module list is reserved for
  future use). So routing OpenAI thinking turns to the Responses path is **not** a
  regression in data handling or PII exposure — no masking/filtering is lost
  because none is currently applied. Forward-looking caveat: if any orchestration
  data-protection module is adopted later, it will cover orchestration turns but
  not OpenAI thinking turns, which would then need an equivalent (e.g. client-side
  redaction). **Revisit this before enabling any orchestration masking/filtering
  module.**
- **Full streaming from day one** — Responses SSE parser built up front (schema
  verified above).

## gpt-5.5 enablement

The path is generic; it works for any OpenAI reasoning model that has a foundation
deployment. `gpt-5` works immediately. `gpt-5.5` requires provisioning a
foundation-models deployment. Once running, it
appears on the next 24h cache refresh (or `PI_SAP_AICORE_REFRESH=1`) with no code
change.
