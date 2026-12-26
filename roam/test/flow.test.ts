// The sign-in flow against a fake AI Core: the person's key and group, asked again while they don't work.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AuthPrompt } from "@earendil-works/pi-roam/v1";
import type { CredentialInteraction } from "@earendil-works/pi-roam/v1/server/auth";
import { aiCoreFlow } from "../src/flow.ts";
import { type FakeAiCore, startFakeAiCore } from "./fake-aicore.ts";

/** An interaction answering each prompt in turn with `answers`, recording what it was asked and told. */
function scripted(answers: readonly ((prompt: AuthPrompt) => string)[]) {
	const asked: AuthPrompt[] = [];
	const told: string[] = [];
	const interaction: CredentialInteraction = {
		signal: new AbortController().signal,
		prompt: async (prompt) => {
			asked.push(prompt);
			const answer = answers[asked.length - 1];
			if (answer === undefined) throw new Error(`unexpected prompt: ${prompt.message}`);
			return answer(prompt);
		},
		notify: (event) => {
			if (event.type === "info") told.push(event.message);
		},
	};
	return { interaction, asked, told };
}

/** The flow run as a person signing in (`null`: no thing). */
function run(interaction: CredentialInteraction) {
	return aiCoreFlow().run(interaction, { method: "api_key", thing: null }, {} as never);
}

describe("the sign-in flow", () => {
	let fake: FakeAiCore;
	beforeEach(async () => {
		fake = await startFakeAiCore({ groups: ["default", "team"], orchestration: ["team"] });
	});
	afterEach(() => fake.close());

	it("offers the tenant's resource groups and keeps the picked one with the key", async () => {
		const { interaction, asked } = scripted([() => JSON.stringify(fake.key), () => "team"]);
		const credential = (await run(interaction)) as { type: string; key: string; env: Record<string, string> };
		const pick = asked[1];
		assert.equal(pick?.type, "select");
		assert.deepEqual(pick.type === "select" ? pick.options.map(({ id }) => id) : [], ["default", "team"]);
		assert.equal(credential.type, "api_key");
		assert.deepEqual(JSON.parse(credential.key), fake.key);
		assert.deepEqual(credential.env, { PI_SAP_AICORE_RESOURCE_GROUP: "team" });
	});

	it("asks for another group while the picked one runs no orchestration", async () => {
		const { interaction, told } = scripted([() => JSON.stringify(fake.key), () => "default", () => "team"]);
		const credential = (await run(interaction)) as { env: Record<string, string> };
		assert.deepEqual(told, ["Resource group default runs no orchestration deployment. Pick another one."]);
		assert.equal(credential.env.PI_SAP_AICORE_RESOURCE_GROUP, "team");
	});

	it("asks for the key again while it is no service key", async () => {
		const { interaction, told } = scripted([() => "{ not json", () => JSON.stringify(fake.key), () => "team"]);
		await run(interaction);
		assert.equal(told.length, 1);
		assert.match(told[0] ?? "", /^That is not a service key/);
	});

	it("ends with why when AI Core's sign-in refuses the key, never showing its secret", async () => {
		const key = { ...fake.key, clientsecret: "wrong-secret-value" };
		const { interaction } = scripted([() => JSON.stringify(key)]);
		await assert.rejects(run(interaction), (error: Error) => {
			assert.match(error.message, /refused the service key \(401\)/);
			assert.doesNotMatch(error.message, /wrong-secret-value/);
			return true;
		});
	});
});

describe("the sign-in flow, a key that may not list resource groups", () => {
	let fake: FakeAiCore;
	beforeEach(async () => {
		fake = await startFakeAiCore({ groups: [], orchestration: ["default"] });
	});
	afterEach(() => fake.close());

	it("asks the group as text", async () => {
		const { interaction, asked } = scripted([() => JSON.stringify(fake.key), () => " default "]);
		const credential = (await run(interaction)) as { env: Record<string, string> };
		assert.equal(asked[1]?.type, "text");
		assert.equal(credential.env.PI_SAP_AICORE_RESOURCE_GROUP, "default");
	});
});
