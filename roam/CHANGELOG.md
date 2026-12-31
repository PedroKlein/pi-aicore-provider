# Changelog

## [Unreleased]

- Gemini tool-call IDs store the `__sig_` thought signature in `thoughtSignature` instead of inflating `ToolCall.id`, unblocking Pi Roam requests such as Ask.
- Claude prompts are cached, for as long as the prompt cache setting says.
- Models with vision see the images that tools answer with.
- GPT-5 Mini and GPT-5 Nano answer, with thinking levels.
- Signing in takes only service keys for SAP's own hosts.
- `PI_SAP_AICORE_PASTE_ONLY=1` stops a server from reading a service key from a file path.
- The plugin's folder works on its own, without the rest of the repository.
- A conversation goes on after a Claude reply is stopped while it writes a tool call.
- Gemini can take over a conversation in the middle of another model's tool calls.

## [0.1.0]

- SAP AI Core as a Pi Roam model provider: sign in with a service key, pick a resource group, models with Refresh.
