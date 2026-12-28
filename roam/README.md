# SAP AI Core

SAP AI Core as a model provider in Pi Roam. Its models are the ones your resource group's orchestration offers, read live
from AI Core, so new models show up without an update.

## Use it

1. In a place's Settings, choose **+ New**, then **SAP AI Core**.
2. Choose **Sign in** and paste your service key JSON, or the path of a `.json` file with it on the Pi's machine
   (`~/.config/sap/ai-core/default.json`).
3. Pick the resource group. Only one with a running orchestration deployment is taken.
4. Choose **Make**. The models reach every session in that place and below it.

The key must be for SAP's own hosts: `*.authentication.<region>.hana.ondemand.com` to sign in and
`api.ai.*.hana.ondemand.com` for the AI API. Any other address is refused.

Make one provider per resource group or tenant, each in the place whose sessions should use it.

## What it does

- **The key stays on the server.** It is kept encrypted in Pi's Secrets. The server gets an OAuth token from it and
  shares it among requests; a session only ever gets that token.
- **Models.** Settings lists them with when they were last read, and **Refresh models** reads them again. They are read
  again every 6 hours while the provider is in use.
- **Prompt caching.** Claude prompts are cached, for 5 minutes or for an hour as the provider's settings say. Other
  models cache by themselves.
- **Sign in again** replaces the key or moves the provider to another resource group. When AI Core refuses the key, the
  status line says so.

## On a server for a team

Anyone who may add a provider can also give the path of a key file, and the server reads it with its own rights. Start the
server with `PI_SAP_AICORE_PASTE_ONLY=1` to turn that off: people then have to paste the key.
