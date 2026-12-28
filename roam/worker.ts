// The SAP AI Core provider on a session's worker: its kind and the request code, the provider's own streams. Each
// request's auth comes from the server (`authorize`): a token minted there, never the service key.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { createProvider } from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { AiCoreProvider } from "./contract.ts";
import { PROVIDER_ID, SAP_AI_CORE_API } from "./core/mapping.ts";
import { sapAiCoreStreams } from "./core/stream.ts";

export default defineFacet((_host, self) => {
	thingHarness(self, AiCoreProvider);
	self.contribute(ModelProviderCode, [
		{
			kind: AiCoreProvider.name,
			load: async () =>
				createProvider({
					id: PROVIDER_ID,
					name: "SAP AI Core",
					// The server resolves each request's auth; nothing here resolves a key.
					auth: { apiKey: { name: "SAP AI Core", resolve: async () => undefined } },
					models: [],
					api: { [SAP_AI_CORE_API]: sapAiCoreStreams },
				}),
		},
	]);
});
