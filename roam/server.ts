// The SAP AI Core provider on the server: its sign-in flow, each provider's account (`Accounts`) and the kind's object,
// and its models' definitions for sessions.
import { defineFacet, invalid, type JsonValue, type PersonId } from "@earendil-works/pi-roam/v1";
import { DEFAULT_PROMPT_CACHE, PromptCache, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelDefinitions, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { AiCoreProvider } from "./contract.ts";
import { messages } from "./messages.ts";
import { aicorePlugin } from "./plugin.ts";
import { Accounts, SigninStore, serveAccounts } from "./src/account.ts";
import { aiCoreFlow } from "./src/flow.ts";

/** Each provider's prompt cache settings: pi's defaults until its Manage changes them. */
const PromptCacheValue = aicorePlugin.thingValue(AiCoreProvider, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** The person a sign-in is adopted for: the caller, when a person. */
function personOf(by: { readonly kind: string; readonly person?: PersonId }): PersonId {
	if (by.kind !== "person" || by.person === undefined) {
		throw invalid("args", "aicore: a person signs in", { message: messages.message("noAttempt") });
	}
	return by.person;
}

export default defineFacet((host, self) => {
	serveAccounts(host);
	self.contribute(CredentialFlows, [aiCoreFlow()]);
	thingServer(host, AiCoreProvider, {
		policy: { restrict: {} },
		values: [PromptCacheValue],
		implement: ({ thing, caller, self: object }) => {
			const account = object.get(Accounts, { thing });
			const promptCache = PromptCacheValue.at(object, thing);
			return {
				account: object.derive([account.account], ([now]) => now),
				info: object.derive([account.status, account.catalog], ([status, catalog]) => ({
					providerType: "sap-ai-core" as ProviderTypeId,
					providerName: "SAP AI Core",
					method: "api_key" as const,
					status,
					catalog,
				})),
				models: object.list("models", account.rows).value,
				modelsRefreshedAt: object.derive([account.refreshedAt], ([at]) => at),
				authorize: (_args, ctx) => account.authorize({}, ctx),
				signInAgain: async ({ attempt }, ctx) => {
					await account.signIn({ person: personOf(caller), attempt }, ctx);
					return null;
				},
				refreshModels: (_args, ctx) => account.refresh({}, ctx),
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
		making: async ({ thing, input, by }, ctx) => {
			if (input.attempt === undefined) {
				throw invalid("args", "aicore: a person signs in", { message: messages.message("noAttempt") });
			}
			await (await ctx.get(Accounts, { thing })).signIn({ person: personOf(by), attempt: input.attempt }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(SigninStore, {})).remove({ thing }, ctx);
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: AiCoreProvider.name,
			definition: async (thing, model, ctx) =>
				((await (await ctx.get(Accounts, { thing })).definition({ model }, ctx)) ?? undefined) as
					| JsonValue
					| undefined,
		},
	]);
});
