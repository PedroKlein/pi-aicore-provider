// The sign-in flow (`aiCoreFlow`): a service key (pasted, or the path of a file on this Pi's machine), checked against
// AI Core, then one of the tenant's resource groups that runs orchestration. Answers pi-ai's API key credential, the
// key's JSON with the group in its `env`, as the CLI's `/login sap-ai-core` stores it.

import type { JsonValue } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { CredentialFlow, CredentialInteraction } from "@earendil-works/pi-roam/v1/server/auth";
import { parsePastedKey } from "../../src/auth.ts";
import { type BtpServiceKey, redactSecret } from "../../src/config.ts";
import { AiCoreClient, TokenProvider } from "../../src/http.ts";
import { AiCoreProvider } from "../contract.ts";
import { messages } from "../messages.ts";

/** The flow's one method. */
const SERVICE_KEY = "api_key";

/** How many times a person may give a key or a group that doesn't work before the sign-in ends. */
const TRIES = 3;

/** The resource group env name the provider's requests read, as the CLI's credential has it. */
export const RESOURCE_GROUP_ENV = "PI_SAP_AICORE_RESOURCE_GROUP";

/** The flow's sign-in, over `fetchImpl` (the network; a test's fake). */
export function aiCoreFlow(fetchImpl: typeof fetch = fetch): CredentialFlow {
	return {
		flow: flowOf(AiCoreProvider),
		methods: [{ method: SERVICE_KEY, label: messages.message("serviceKey") }],
		failures: "own",
		run: async (interaction) => {
			const key = await askKey(interaction);
			const client = new AiCoreClient(key, new TokenProvider(Date.now, fetchImpl), fetchImpl);
			const groups = await resourceGroups(client, key, interaction.signal);
			const group = await askGroup(interaction, client, groups);
			const credential: JsonValue = {
				type: "api_key",
				key: JSON.stringify(key),
				env: { [RESOURCE_GROUP_ENV]: group },
			};
			return credential;
		},
	};
}

/** The service key the person gives: its JSON or the path of a file with it, asked again while it doesn't parse. */
async function askKey(interaction: CredentialInteraction): Promise<BtpServiceKey> {
	for (let tried = 1; ; tried++) {
		const answer = await interaction.prompt({
			type: "secret",
			message: "Service key JSON, or the path of a .json file with it on this Pi's machine",
			placeholder: "~/.config/sap/ai-core/default.json",
		});
		try {
			return parsePastedKey(answer);
		} catch (error) {
			const why = `That is not a service key: ${(error as Error).message}`;
			if (tried >= TRIES) throw new Error(why);
			interaction.notify({ type: "info", message: why });
		}
	}
}

/** The tenant's provisioned resource groups; none when the key may not list them (the person types one then). */
async function resourceGroups(client: AiCoreClient, key: BtpServiceKey, signal: AbortSignal): Promise<string[]> {
	try {
		const answer = await client.get<{ resources?: { resourceGroupId?: string; status?: string }[] }>(
			"admin/resourceGroups",
			"default",
			{ signal },
		);
		return (answer.resources ?? [])
			.filter(({ status }) => status === undefined || status === "PROVISIONED")
			.flatMap(({ resourceGroupId }) => (resourceGroupId === undefined ? [] : [resourceGroupId]))
			.toSorted();
	} catch (error) {
		const text = redactSecret((error as Error).message, key);
		const refused = /^OAuth token request failed (\d+)/.exec(text);
		if (refused !== null) {
			throw new Error(
				`SAP AI Core's sign-in refused the service key (${refused[1]}). Check its client ID and secret.`,
			);
		}
		return [];
	}
}

/** The resource group the person picks (or types), asked again while it runs no orchestration. */
async function askGroup(
	interaction: CredentialInteraction,
	client: AiCoreClient,
	groups: readonly string[],
): Promise<string> {
	for (let tried = 1; ; tried++) {
		const group = (
			groups.length === 0
				? await interaction.prompt({ type: "text", message: "Resource group", placeholder: "default" })
				: await interaction.prompt({
						type: "select",
						message: "Resource group",
						options: groups.map((id) => ({ id, label: id })),
						...(groups.includes("default") ? { default: "default" } : {}),
					})
		).trim();
		try {
			interaction.notify({ type: "progress", message: `Checking resource group ${group}…` });
			await client.resolveOrchestrationDeploymentId(group, interaction.signal);
			return group;
		} catch {
			const why = `Resource group ${group} runs no orchestration deployment.`;
			if (tried >= TRIES) throw new Error(why);
			interaction.notify({ type: "info", message: `${why} Pick another one.` });
		}
	}
}
