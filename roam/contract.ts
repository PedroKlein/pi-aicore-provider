// The SAP AI Core model provider kind: a service key signed in to one resource group, its models those the group's
// orchestration offers. Shared by every facet.
import { editor, nul, obj, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { aicorePlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** What everyone let in sees of a provider's sign-in: its resource group and AI API host (`null`: none yet). */
export const Account = union([nul(), obj({ resourceGroup: str(), apiHost: str() })]);
export type Account = Static<typeof Account>;

/** An SAP AI Core model provider: made by a person's finished sign-in (`attempt`). */
export const AiCoreProvider = aicorePlugin.thing("provider", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: { account: Account },
	ticks: {},
	input: obj({ attempt: opt(AttemptId) }),
});
