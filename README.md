# pi-aicore-provider

A [Pi](https://github.com/earendil-works/pi) extension that adds SAP AI Core as
a model provider. It reads the model list from your AI Core resource group, so
new models show up without a provider update. Streaming, tool calls, reasoning,
and cost reporting are supported.

The provider ID is `sap-ai-core`. Models appear as `sap-ai-core/<model-id>`,
for example `sap-ai-core/claude-4.5-sonnet` or `sap-ai-core/gpt-5`.

The same code is also a [Pi Roam](#pi-roam) plugin, `pedroklein.aicore`, in
[`roam/`](./roam/).

## Quick start

You need Pi, an SAP AI Core service key, and the name of an AI Core resource
group that has an orchestration deployment.

1. Install the extension:

   ```bash
   pi install git:github.com/PedroKlein/pi-aicore-provider
   ```

2. Start Pi and log in:

   ```text
   /login sap-ai-core
   ```

3. Paste the service-key JSON, or the path to a `.json` file that contains it.
   A service key looks like this:

   ```json
   {
     "clientid": "sb-...",
     "clientsecret": "...",
     "url": "https://<subdomain>.authentication.<region>.hana.ondemand.com",
     "serviceurls": {
       "AI_API_URL": "https://api.ai.prod.<region>.aws.ml.hana.ondemand.com"
     }
   }
   ```

4. Enter the AI-Resource-Group, for example `default`. Login has no implicit
   group. It checks the key against the group you enter and saves that group
   with the credential.

5. List the models:

   ```bash
   pi --list-models sap-ai-core
   ```

6. Start a session with one of them:

   ```bash
   pi --model sap-ai-core/claude-4.5-sonnet
   ```

## How-to guides

### Use a different resource group

Run `/login sap-ai-core` again and enter the new group. A login credential
always uses the group saved with it.

For an environment-variable or file credential, set the group instead:

```bash
export PI_SAP_AICORE_RESOURCE_GROUP=my-group
pi
```

### Run without `/login`

Use this for CI or other non-interactive runs. Pick one option.

Put the whole service key in an environment variable:

```bash
export AICORE_SERVICE_KEY='{"clientid":"...","clientsecret":"...","url":"...","serviceurls":{"AI_API_URL":"..."}}'
export PI_SAP_AICORE_RESOURCE_GROUP=default
pi --model sap-ai-core/gpt-5 -p "Explain monads in one paragraph."
```

Or save the key as `~/.config/sap/ai-core/default.json`. To keep a separate
key for one resource group, save it as `~/.config/sap/ai-core/default.<group>.json`
and set `PI_SAP_AICORE_RESOURCE_GROUP=<group>`.

If you are moving from an older setup that uses four variables, set all of
them:

```bash
export AICORE_CLIENT_ID=...
export AICORE_CLIENT_SECRET=...
export AICORE_AUTH_URL=https://<subdomain>.authentication.<region>.hana.ondemand.com
export AICORE_BASE_URL=https://api.ai.prod.<region>.aws.ml.hana.ondemand.com
```

### Use reasoning

Add a thinking level to the model name:

```bash
pi --model sap-ai-core/claude-4.5-sonnet:high
pi --model sap-ai-core/gpt-5:high
```

OpenAI reasoning models need a running `foundation-models` deployment in the
resource group. Without one, the provider lists the model without thinking
levels.

### Keep prompts cached for longer

Claude prompts are cached for 5 minutes. To cache them for an hour instead:

```bash
PI_CACHE_RETENTION=long pi --model sap-ai-core/claude-4.5-sonnet
```

An hour-long cache costs more to write, so it only pays off when you often pause
for more than 5 minutes. In Pi Roam, set this in the provider's settings.

### Refresh the model list

The provider caches discovery results for 24 hours. To fetch them again:

```bash
PI_SAP_AICORE_REFRESH=1 pi --list-models sap-ai-core
```

### Turn on debug logging

```bash
PI_SAP_AICORE_DEBUG_LOG=/tmp/aicore.log pi --list-models sap-ai-core
tail -20 /tmp/aicore.log
```

## Troubleshooting

### No `sap-ai-core` models are listed

Turn on [debug logging](#turn-on-debug-logging) and check the log.

- `no ambient service key`: no credential was found. Run `/login sap-ai-core`
  or set `AICORE_SERVICE_KEY`.
- `discovery failed for resource group '<group>'`: the group is wrong or has
  no models. Log in again with the right group, or fix
  `PI_SAP_AICORE_RESOURCE_GROUP`.
- `401` during discovery: the service key is invalid, or its URLs belong to a
  different region. Create a new key and log in again.

### `Model name '<model>' is not supported`

AI Core listed the model, but the orchestration deployment in that resource
group rejected it. Pick another model. OpenAI reasoning models with a running
foundation deployment don't use orchestration, so they don't hit this error.

### A model is marked `(deprecated)`

AI Core has scheduled that model version for retirement. If AI Core suggested
a replacement, the model description lists it.

### Context overflow errors repeat

The provider rewrites AI Core overflow errors to start with
`context_length_exceeded:` so Pi can compact the session and retry. If that
doesn't happen, turn on debug logging and include the logged error in an issue.

### Gemini reports a missing `thought_signature`

SAP embeds Gemini thought signatures in tool-call IDs (`<id>__sig_<signature>`).
The provider saves the short ID and the signature apart, and joins them again
when it sends the conversation back to the same model. Gemini answers 400 when
the signature is missing.

After installing a fixed provider, use `/reload` or restart Pi. If the
session history already contains rewritten IDs, start a fresh session;
missing signatures cannot be reconstructed. History that still contains
SAP's original IDs keeps working. After going back to an older provider version,
a conversation waiting on a tool result fails until you send a new message.

### Responses arrive in large chunks

Orchestration sometimes sends a large block of text instead of token-sized
deltas. Pi still renders the response correctly.

## Reference

### Credential sources

The provider checks these sources in order and uses the first one it finds.

| Order | Source | Resource group |
|---|---|---|
| 1 | Credential saved by `/login sap-ai-core` | Saved with the credential |
| 2 | `AICORE_SERVICE_KEY` | `PI_SAP_AICORE_RESOURCE_GROUP`, or `default` |
| 3 | `PI_SAP_AICORE_KEY_FILE`, or `~/.config/sap/ai-core/default[.<group>].json` | `PI_SAP_AICORE_RESOURCE_GROUP`, or `default` |
| 4 | `AICORE_CLIENT_ID`, `AICORE_CLIENT_SECRET`, `AICORE_AUTH_URL`, `AICORE_BASE_URL` | `PI_SAP_AICORE_RESOURCE_GROUP`, or `default` |

A service key must contain `clientid`, `clientsecret`, `url`, and
`serviceurls.AI_API_URL`. Other fields are kept and ignored.

### Environment variables

| Variable | Description |
|---|---|
| `AICORE_SERVICE_KEY` | Complete service-key JSON. |
| `AICORE_CLIENT_ID` | Client ID for the four-variable credential. |
| `AICORE_CLIENT_SECRET` | Client secret for the four-variable credential. |
| `AICORE_AUTH_URL` | Authentication URL for the four-variable credential. |
| `AICORE_BASE_URL` | AI API URL for the four-variable credential. |
| `PI_SAP_AICORE_RESOURCE_GROUP` | Resource group for credentials not saved by `/login`. Default: `default`. |
| `PI_SAP_AICORE_KEY_FILE` | Service-key file to read instead of `~/.config/sap/ai-core`. |
| `PI_SAP_AICORE_REFRESH` | `1`, `true`, or `yes` skips the model cache. |
| `PI_CACHE_RETENTION` | `long` caches Claude prompts for an hour instead of 5 minutes. |
| `PI_SAP_AICORE_PASTE_ONLY` | Pi Roam only: `1` refuses a file path at sign-in, for a server people share. |
| `PI_SAP_AICORE_DEBUG_LOG` | File that receives timestamped provider log lines. |

### Model routing

| Model | Endpoint |
|---|---|
| OpenAI reasoning model with a running `foundation-models` deployment | OpenAI Responses API on that deployment |
| GPT-5 Mini and GPT-5 Nano, which AI Core refuses on the Responses API | AI Core orchestration |
| Every other model | AI Core orchestration |

### Prompt caching

| Models | Caching |
|---|---|
| Claude | The provider marks the system prompt, the tools and the newest message, so each request reads the earlier conversation from cache. |
| Claude 3 and 4 | Same, but always for 5 minutes. |
| Every other model | Whatever the model does by itself. The provider sends no markers. |

### Model cache

Discovery results are stored in
`${XDG_CACHE_HOME:-~/.cache}/pi-sap-ai-core/models-<group>-<tenant>.json`.
`<tenant>` is a hash of the key's authentication URL, AI API URL, and client
ID. The client secret is not part of the cache name. Entries expire after 24
hours. If a refresh fails, the provider uses the previous entry.

### oh-my-pi

The package also has an oh-my-pi entry point. It reads `AICORE_SERVICE_KEY` or
a service-key file at startup. It does not support `/login`.

### Pi Roam

[`roam/`](./roam/) is a Pi Roam plugin (`pedroklein.aicore`) over the same
request code. Install this repository's folder as a plugin source; the
repository's `package.json` names the plugin folder (`chord.plugins`).

You make one SAP AI Core provider per resource group in a place's Settings. The
sign-in takes the service key JSON, or the path of a file with it, and offers
the tenant's resource groups that run orchestration. The key is kept in Pi's
Secrets. The server gets one OAuth token and the group's orchestration
deployment and hands only those to each session's requests. The key never
reaches a session. [`roam/README.md`](./roam/README.md) has the details.

## How it works

The provider asks AI Core for the models in your resource group, keeps the
ones available through orchestration, and drops retired versions. It also
reads the running foundation deployments, so OpenAI reasoning models can use
the Responses API. Each Pi model stores the AI Core name and deployment it
needs, so a model restored from Pi's saved model list keeps the same route.

[`ARCHITECTURE.md`](./ARCHITECTURE.md) explains the design in more detail.

## Development

```bash
git clone https://github.com/PedroKlein/pi-aicore-provider
cd pi-aicore-provider
npm install
npm test
npm run typecheck
```

Load the local copy in Pi:

```bash
pi -e ./src/pi.ts --list-models sap-ai-core
```

The Pi Roam plugin checks and tests against the Pi desktop app's runtime,
linked into `node_modules` (run it again after a Pi update):

```bash
npm run roam:link
npm run roam:check
npm run roam:test
```

`roam/` works on its own: it has the code it shares with the extensions in
`roam/core/`, and a `package.json` and lock file of its own. After changing its
dependencies, renew that lock file too:

```bash
npm install --prefix roam --workspaces=false --package-lock-only
```

## License

[MIT](./LICENSE)
