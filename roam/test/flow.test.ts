// The sign-in flow against a fake AI Core: the person's key and group, asked again while they don't work.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AuthPrompt } from "@earendil-works/pi-roam/v1";
import type { CredentialInteraction } from "@earendil-works/pi-roam/v1/server/auth";
import { aiCoreFlow } from "../src/flow.ts";
import { FAKE_SECRET, type FakeAiCore, startFakeAiCore } from "./fake-aicore.ts";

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

/** A service key as SAP issues it, with the secret the fake takes. */
const KEY = {
	clientid: "fake-client",
	clientsecret: FAKE_SECRET,
	url: "https://my-tenant.authentication.eu10.hana.ondemand.com",
	serviceurls: { AI_API_URL: "https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com" },
};

/** The flow run as a person signing in (`null`: no thing), SAP's hosts answered by `fake`. */
function run(interaction: CredentialInteraction, fake: FakeAiCore) {
	const toFake: typeof fetch = (input, init) => {
		const { pathname, search } = new URL(String(input));
		return fetch(`${fake.key.url}${pathname}${search}`, init);
	};
	return aiCoreFlow(toFake).run(interaction, { method: "api_key", thing: null }, {} as never);
}

describe("the sign-in flow", () => {
	let fake: FakeAiCore;
	beforeEach(async () => {
		fake = await startFakeAiCore({ groups: ["default", "team"], orchestration: ["team"] });
	});
	afterEach(() => fake.close());

	it("offers the tenant's resource groups and keeps the picked one with the key", async () => {
		const { interaction, asked } = scripted([() => JSON.stringify(KEY), () => "team"]);
		const credential = (await run(interaction, fake)) as { type: string; key: string; env: Record<string, string> };
		const pick = asked[1];
		assert.equal(pick?.type, "select");
		assert.deepEqual(pick.type === "select" ? pick.options.map(({ id }) => id) : [], ["default", "team"]);
		assert.equal(credential.type, "api_key");
		assert.deepEqual(JSON.parse(credential.key), KEY);
		assert.deepEqual(credential.env, { PI_SAP_AICORE_RESOURCE_GROUP: "team" });
	});

	it("asks for another group while the picked one runs no orchestration", async () => {
		const { interaction, told } = scripted([() => JSON.stringify(KEY), () => "default", () => "team"]);
		const credential = (await run(interaction, fake)) as { env: Record<string, string> };
		assert.deepEqual(told, ["Resource group default runs no orchestration deployment. Pick another one."]);
		assert.equal(credential.env.PI_SAP_AICORE_RESOURCE_GROUP, "team");
	});

	it("asks for the key again while it is no service key", async () => {
		const { interaction, told } = scripted([() => "{ not json", () => JSON.stringify(KEY), () => "team"]);
		await run(interaction, fake);
		assert.equal(told.length, 1);
		assert.match(told[0] ?? "", /^That is not a service key/);
	});

	it("ends with why when AI Core's sign-in refuses the key, never showing its secret", async () => {
		const key = { ...KEY, clientsecret: "wrong-secret-value" };
		const { interaction } = scripted([() => JSON.stringify(key)]);
		await assert.rejects(run(interaction, fake), (error: Error) => {
			assert.match(error.message, /refused the service key \(401\)/);
			assert.doesNotMatch(error.message, /wrong-secret-value/);
			return true;
		});
	});
});

describe("the sign-in flow, a key for hosts that aren't SAP's", () => {
	const others = {
		"another sign-in host": { ...KEY, url: "https://example.com" },
		"another AI API host": { ...KEY, serviceurls: { AI_API_URL: "https://example.com" } },
		"a customer's app on SAP's platform": {
			...KEY,
			serviceurls: { AI_API_URL: "https://my-app.cfapps.eu10.hana.ondemand.com" },
		},
		"a host that only starts like SAP's": { ...KEY, url: `${KEY.url}.example.com` },
		"no https": { ...KEY, url: KEY.url.replace("https", "http") },
		"another port": { ...KEY, url: `${KEY.url}:8443` },
		"this machine": { ...KEY, serviceurls: { AI_API_URL: "http://127.0.0.1:8799" } },
	};
	for (const [what, key] of Object.entries(others)) {
		it(`refuses ${what} and connects nowhere`, async () => {
			const fake = await startFakeAiCore();
			try {
				const give = () => JSON.stringify(key);
				const { interaction } = scripted([give, give, give]);
				await assert.rejects(run(interaction, fake), /is not an SAP AI Core address/);
				assert.deepEqual(fake.seen, []);
			} finally {
				await fake.close();
			}
		});
	}
});

describe("the sign-in flow, a key in a file", () => {
	let fake: FakeAiCore;
	let folder: string;
	let file: string;
	beforeEach(async () => {
		fake = await startFakeAiCore();
		folder = await mkdtemp(join(tmpdir(), "aicore-key-"));
		file = join(folder, "key.json");
		await writeFile(file, JSON.stringify(KEY));
	});
	afterEach(async () => {
		delete process.env.PI_SAP_AICORE_PASTE_ONLY;
		await fake.close();
		await rm(folder, { recursive: true, force: true });
	});

	it("reads the key from its path", async () => {
		const { interaction, asked } = scripted([() => file, () => "default"]);
		const credential = (await run(interaction, fake)) as { key: string };
		assert.match(asked[0]?.message ?? "", /path of a \.json file/);
		assert.deepEqual(JSON.parse(credential.key), KEY);
	});

	it("takes only a pasted key where the server says so", async () => {
		process.env.PI_SAP_AICORE_PASTE_ONLY = "1";
		const { interaction, asked, told } = scripted([() => file, () => JSON.stringify(KEY), () => "default"]);
		const credential = (await run(interaction, fake)) as { key: string };
		assert.equal(asked[0]?.message, "Service key JSON");
		assert.match(told[0] ?? "", /^That is not a service key/);
		assert.deepEqual(JSON.parse(credential.key), KEY);
	});
});

describe("the sign-in flow, a key that may not list resource groups", () => {
	let fake: FakeAiCore;
	beforeEach(async () => {
		fake = await startFakeAiCore({ groups: [], orchestration: ["default"] });
	});
	afterEach(() => fake.close());

	it("asks the group as text", async () => {
		const { interaction, asked } = scripted([() => JSON.stringify(KEY), () => " default "]);
		const credential = (await run(interaction, fake)) as { env: Record<string, string> };
		assert.equal(asked[1]?.type, "text");
		assert.equal(credential.env.PI_SAP_AICORE_RESOURCE_GROUP, "default");
	});
});
