// SAP AI Core on a real Pi, against a fake AI Core: a person's sign-in makes the provider, its models come from AI
// Core, and a session answers through it, its worker given the server's token, never the service key.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type InterfaceRef,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { type ModelProvider, type ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner as machineOwner,
	type PagePerson,
	Place,
	TEST_PLACES,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { AiCoreProvider } from "../contract.ts";
import { type FakeAiCore, startFakeAiCore } from "./fake-aicore.ts";

/** The repository: its package.json names the plugin folder (`roam`). */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

let fake: FakeAiCore;
let cache: string;
let t: TestServer;
let owner: PagePerson;
let pi: WorkspaceId;

beforeEach(async () => {
	fake = await startFakeAiCore({ answer: "Hello from AI Core." });
	// The model lists' cache (`discoverModels`) goes to a folder of the test's own, not the machine's.
	cache = await mkdtemp(join(tmpdir(), "aicore-cache-"));
	process.env.XDG_CACHE_HOME = cache;
	t = await testServer({ plugins: [ROOT, TEST_PLACES] }, context);
	owner = await machineOwner(t, context);
	pi = await asServer(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx));
	// Pi's file vault is made when its kind registers: a sign-in saved before it is refused.
	await asServer(async (ctx) =>
		until((await ctx.get(OneThing, { kind: FileVaultKind.name })).thing, (id) => id !== "", within("the vault", ctx)),
	);
});

afterEach(async () => {
	await t?.close(context);
	await fake.close();
	await rm(cache, { recursive: true, force: true });
});

function asServer<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return t.host.root(fn, context);
}

async function as<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await t.client(who, context)).root(fn, context);
}

/** A finished sign-in of the owner's to `key`'s `default` group, held for a make or a sign-in again. */
function heldSignIn(key: object) {
	const credential = { type: "api_key", key: JSON.stringify(key), env: { PI_SAP_AICORE_RESOURCE_GROUP: "default" } };
	return asServer(async (ctx) =>
		(await ctx.get(CredentialSignIns, { person: owner.person })).hold(
			{ flow: flowOf(AiCoreProvider), credential },
			ctx,
		),
	);
}

/** The owner's provider in `where` (Global by default), made with a finished sign-in to `key` (the fake's by default). */
async function signedInProvider(key: object = fake.key, where: WorkspaceId = pi): Promise<ProviderId> {
	const attempt = await heldSignIn(key);
	return as(owner, async (ctx) => {
		const here = await ctx.get(Workspace, { workspace: where });
		await until(here.state, () => here.makeThing !== undefined, within("Make in Global", ctx));
		const made = await here.makeThing!({ kind: AiCoreProvider.name, name: "SAP AI Core", input: { attempt } }, ctx);
		return made.thing as ProviderId;
	});
}

/** Runs `fn` with the owner's hold of `provider` as a model provider. */
function holding<T>(
	provider: ProviderId,
	fn: (ref: InterfaceRef<typeof ModelProvider>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
) {
	return as(owner, async (ctx) => {
		const held = await ctx.get(AiCoreProvider.contract, { workspace: pi, thing: provider });
		return fn(held as unknown as InterfaceRef<typeof ModelProvider>, ctx);
	});
}

/** The provider's models' ids, once listed. */
function modelsOf(provider: ProviderId): Promise<string[]> {
	return holding(provider, async (ref, ctx) => {
		const list = await until(ref.models, (now) => now.rows.length > 0, within("the models", ctx));
		return list.rows.map(({ model }) => model);
	});
}

/** Sends `text` to `session`'s agent and answers its reply's text. */
async function ask(session: SessionId, text: string, answers: number): Promise<string | undefined> {
	return as(owner, async (ctx) => {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session, conversation: main });
		await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		const read = withTicks(feed, "read")!;
		await until(
			read.view,
			(view) =>
				((view as ConversationView | null)?.entries.filter((entry) => entry.kind === "pi.assistant").length ?? 0) >=
				answers,
			within("the answer", ctx),
		);
		const { items } = await read.entries({ limit: 20, order: "descending" }, ctx);
		const message = (items as EntryRecord[]).find((entry) => entry.kind === "pi.assistant")?.model?.[0];
		return message?.role === "assistant"
			? message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
			: undefined;
	});
}

it("lists the group's models and answers a session through the server's one token", async () => {
	const provider = await signedInProvider();
	assert.deepEqual(await modelsOf(provider), ["claude-4.5-sonnet"]);
	await asServer(async (ctx) => {
		const offered = await ctx.get(SessionModels, { workspace: pi, agents: "new" });
		await until(offered.providers, (now) => now.includes(provider), within("offered to new sessions", ctx));
	});
	const session = await asServer(async (ctx) => {
		const { workspace } = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{
				workspace: pi,
				name: "Ask AI Core",
				input: { model: { provider, model: ids.model("claude-4.5-sonnet"), thinking: "off" } },
				by: { kind: "person", person: owner.person },
			},
			ctx,
		);
		return sessionOf(workspace);
	});

	assert.equal(await ask(session, "Hi", 1), "Hello from AI Core.");
	assert.equal(await ask(session, "Again", 2), "Hello from AI Core.");

	const tokens = fake.seen.filter(({ path }) => path === "/oauth/token");
	const completions = fake.seen.filter(({ path }) => path.endsWith("/v2/completion"));
	const lookups = fake.seen.filter(({ path }) => path.includes("scenarioId=orchestration"));
	assert.equal(tokens.length, 1, "one token for the model list and both turns");
	assert.equal(lookups.length, 1, "the orchestration deployment looked up once, on the server");
	assert.equal(completions.length, 2);
	for (const request of completions) {
		assert.equal(request.authorization, "Bearer token-1");
		assert.equal(request.group, "default");
	}
});

it("asks to sign in again once AI Core refuses the key, and takes a new one", async () => {
	const provider = await signedInProvider({ ...fake.key, clientsecret: "rotated-away" });
	await holding(provider, async (ref, ctx) => {
		await until(ref.info, (info) => info.status === "signInAgain", within("Sign in again", ctx));
		const models = await ref.models.watch(ctx);
		assert.equal(models.value.rows.length, 0);
		await models.stop();
	});
	const attempt = await heldSignIn(fake.key);
	await holding(provider, async (ref, ctx) => {
		await ref.signInAgain!({ attempt }, ctx);
		await until(ref.info, (info) => info.status === "signedIn", within("signed in", ctx));
	});
	assert.deepEqual(await modelsOf(provider), ["claude-4.5-sonnet"]);
});

it("gives its models to the sessions of its place and below, not to those beside it", async () => {
	const [sap, other] = await asServer(async (ctx) => {
		const things = await ctx.get(Things, {});
		const by = { kind: "person", person: owner.person } as const;
		const made = async (name: string) =>
			(await makeWorkspace(things, Place, { workspace: pi, name, input: {}, by }, ctx)).workspace;
		return [await made("SAP"), await made("Personal")];
	});
	const provider = await signedInProvider(fake.key, sap);
	const offered = (workspace: WorkspaceId) =>
		asServer(async (ctx) => {
			const list = await ctx.get(SessionModels, { workspace, agents: "new" });
			await until(list.complete, (complete) => complete, within("the offer", ctx));
			return list.providers.value.includes(provider);
		});
	await asServer(async (ctx) => {
		const list = await ctx.get(SessionModels, { workspace: sap, agents: "new" });
		await until(list.providers, (now) => now.includes(provider), within("offered in SAP", ctx));
	});
	assert.equal(await offered(other), false);
	assert.equal(await offered(pi), false);
});
