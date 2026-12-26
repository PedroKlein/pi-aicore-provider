// One provider's sign-in and models on the server (`Accounts`, keyed by the provider): its service key in Secrets (the
// row keeps the token, its resource group and AI API address), one OAuth token minted here and shared by every request
// (a session's worker gets the token, never the key), and its models as AI Core lists them for the group, refreshed by
// hand and every few hours.

import {
	type Context,
	type Ctx,
	type EpochMs,
	type FacetHost,
	int,
	invalid,
	type JsonValue,
	method,
	nul,
	obj,
	oneOf,
	type PersonId,
	type PiRoamPrincipal,
	type Static,
	sleep,
	str,
	ThingId,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	ModelCatalog,
	ModelId,
	type ModelInfo,
	ModelsRefreshedAt,
	RequestAuth,
} from "@earendil-works/pi-roam/v1/providers";
import { saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelRows, modelInfo, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { type BtpServiceKey, parseServiceKey, redactSecret } from "../../src/config.ts";
import { discoverModels, filterUsableModels } from "../../src/discovery.ts";
import { AiCoreClient, TokenProvider } from "../../src/http.ts";
import { toPiModels } from "../../src/mapping.ts";
import { Account, AiCoreProvider } from "../contract.ts";
import { messages } from "../messages.ts";
import { aicorePlugin } from "../plugin.ts";
import { RESOURCE_GROUP_ENV } from "./flow.ts";

/** The env name telling the provider's request code the AI API address its token is for (`requestClient`). */
const API_URL_ENV = "PI_SAP_AICORE_API_URL";

/** The env name telling the request code the group's orchestration deployment, resolved here. */
const DEPLOYMENT_ENV = "PI_SAP_AICORE_ORCHESTRATION_DEPLOYMENT";

/** How often the models are listed again while the provider is held. */
const REFRESH_EVERY_MS = 6 * 60 * 60 * 1000;

/** Each provider's sign-in: its key's Secrets token, resource group, AI API address, and when the key was refused. */
const Signins = aicorePlugin.table("signins", {
	version: 1,
	columns: { thing: ThingId, token: str(), resourceGroup: str(), apiUrl: str(), refusedAt: int() },
	key: ["thing"],
});

/** A provider's sign-in as its row has it. */
const SigninRow = obj({ token: str(), resourceGroup: str(), apiUrl: str(), refusedAt: int() });

/** The sign-ins' store: one row per provider. Server code of this plugin only. */
export const SigninStore = aicorePlugin.local("signin-store", {
	version: 1,
	params: {},
	members: {
		get: method(obj({ thing: ThingId }), union([nul(), SigninRow])),
		put: method(obj({ thing: ThingId, row: SigninRow }), nul()),
		remove: method(obj({ thing: ThingId }), nul()),
	},
});

/** One provider's sign-in and models (see the file's head). Server code of this plugin only. */
export const Accounts = aicorePlugin.local("accounts", {
	version: 1,
	params: { thing: ThingId },
	members: {
		account: Account,
		status: oneOf("signedIn", "signInAgain"),
		rows: ModelRows,
		catalog: ModelCatalog,
		refreshedAt: ModelsRefreshedAt,
		definition: method(obj({ model: ModelId }), unknown()),
		refresh: method(obj({}), nul()),
		authorize: method(obj({}), RequestAuth),
		signIn: method(obj({ person: str(), attempt: AttemptId }), nul()),
	},
});

/** A provider's sign-in as its row has it. */
type Signin = Static<typeof SigninRow>;

/** The models as last listed: none yet, listed (with their definitions apart), or a failed first listing. */
type Listing =
	| { readonly kind: "none" }
	| { readonly kind: "listed"; readonly infos: readonly ModelInfo[]; readonly at: number }
	| { readonly kind: "failed"; readonly details: string };

/** Serves `Accounts` on `host`, reaching AI Core through `fetchImpl` (a test's fake). */
export function serveAccounts(host: FacetHost<PiRoamPrincipal>, fetchImpl: typeof fetch = fetch): void {
	host.serve(SigninStore, (_params, self) => {
		const table = self.table(Signins);
		const write = (ctx: Ctx<PiRoamPrincipal>, change: (tx: Parameters<Parameters<typeof self.tx>[0]>[0]) => void) =>
			self.tx(async (tx) => {
				change(tx);
				return null;
			}, ctx);
		return {
			get: async ({ thing }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(table, { thing });
					return row === undefined
						? null
						: {
								token: row.token,
								resourceGroup: row.resourceGroup,
								apiUrl: row.apiUrl,
								refusedAt: row.refusedAt,
							};
				}, ctx),
			put: ({ thing, row }, ctx) => write(ctx, (tx) => tx.put(table, { thing, ...row })),
			remove: ({ thing }, ctx) => write(ctx, (tx) => tx.delete(table, { thing })),
		};
	});
	// One token per service key for the facet's life, whichever object of a provider asks: it outlives their holds.
	const tokens = new TokenProvider(Date.now, fetchImpl);
	// Each group's orchestration deployment, by AI API and group, resolved once for every request (Refresh forgets it).
	const deployments = new Map<string, string>();
	host.serve(Accounts, ({ thing }, self) => {
		const store = self.get(SigninStore, {});
		const secrets = self.get(Secrets, {});
		const signin = self.writable<Signin | null>(null);
		const listing = self.writable<Listing>({ kind: "none" });
		let definitions = new Map<string, JsonValue>();

		const readKey = (row: Signin, ctx: Context) =>
			withSecret(secrets, { thing, token: row.token }, (bytes) => keyOf(bytes), ctx);

		const list = async (force: boolean, ctx: Context) => {
			const row = signin.value;
			if (row === null) return;
			try {
				const key = await readKey(row, ctx);
				await mint(key, row, ctx);
				const found = await discoverModels({
					client: new AiCoreClient(key, tokens, fetchImpl),
					resourceGroup: row.resourceGroup,
					forceRefresh: force,
				});
				const models = toPiModels(filterUsableModels(found.models).usable, row.apiUrl, found.deployments);
				definitions = new Map(models.map((model) => [model.id, model as unknown as JsonValue]));
				listing.set({
					kind: "listed",
					infos: models.map((model) => modelInfo(model)),
					at: Date.now() - (found.cacheAgeMs ?? 0),
				});
			} catch (error) {
				const details = (error as Error).message;
				if (listing.value.kind !== "listed") listing.set({ kind: "failed", details });
				if (force) throw invalid("args", details, { message: messages.message("refreshFailed") });
				return;
			}
			if (force) deployments.delete(`${row.apiUrl}|${row.resourceGroup}`);
		};

		const orchestration = async (client: AiCoreClient, row: Signin, ctx: Context) => {
			const at = `${row.apiUrl}|${row.resourceGroup}`;
			const known = deployments.get(at);
			if (known !== undefined) return known;
			const found = await client.resolveOrchestrationDeploymentId(row.resourceGroup, ctx.abortSignal);
			deployments.set(at, found);
			return found;
		};

		const mark = async (row: Signin, refusedAt: number, ctx: Context) => {
			const now = { ...row, refusedAt };
			await store.put({ thing, row: now }, ctx);
			signin.set(now);
		};

		/** A token for `row`'s key; AI Core's sign-in refusing the key marks it refused until it takes it again. */
		const mint = async (key: BtpServiceKey, row: Signin, ctx: Context) => {
			try {
				const token = await tokens.getToken(key);
				if (row.refusedAt > 0) await mark(row, 0, ctx);
				return token;
			} catch (error) {
				const text = redactSecret((error as Error).message, key);
				const refused = /^OAuth token request failed 40[01]/.test(text);
				if (refused && row.refusedAt === 0) await mark(row, Date.now(), ctx);
				throw invalid("args", text, { message: messages.message(refused ? "keyRefused" : "unreachable") });
			}
		};

		// The models are listed before the object answers (from discovery's cache when it has them), so a session's
		// first look at them sees them all.
		self.open(
			async (ctx) => {
				signin.set(await store.get({ thing }, ctx));
				await list(false, ctx);
			},
			() => {},
		);
		self.onLive(async (ctx) => {
			for (;;) {
				await sleep(REFRESH_EVERY_MS, ctx);
				await list(false, ctx);
			}
		});

		return {
			account: self.derive([signin], ([row]) =>
				row === null ? null : { resourceGroup: row.resourceGroup, apiHost: new URL(row.apiUrl).host },
			),
			status: self.derive([signin], ([row]) => (row === null || row.refusedAt > 0 ? "signInAgain" : "signedIn")),
			rows: modelRows(
				self,
				self.derive([listing], ([now]) => (now.kind === "listed" ? [...now.infos] : [])),
			),
			catalog: self.derive(
				[listing],
				([now]): ModelCatalog =>
					now.kind === "failed"
						? { kind: "failed", message: messages.message("refreshFailed"), details: now.details }
						: { kind: "listed" },
			),
			refreshedAt: self.derive([signin, listing], ([row, now]): ModelsRefreshedAt => {
				if (row === null) return { kind: "none" };
				return now.kind === "listed" ? { kind: "refreshed", at: now.at as EpochMs } : { kind: "never" };
			}),
			definition: async ({ model }) => definitions.get(model) ?? null,
			refresh: async (_args, ctx) => {
				if (signin.value === null) throw notSignedIn();
				await list(true, ctx);
				return null;
			},
			authorize: async (_args, ctx) => {
				const row = signin.value;
				if (row === null) throw notSignedIn();
				const key = await readKey(row, ctx);
				const token = await mint(key, row, ctx);
				let deployment: string;
				try {
					deployment = await orchestration(new AiCoreClient(key, tokens, fetchImpl), row, ctx);
				} catch (error) {
					throw invalid("args", redactSecret((error as Error).message, key), {
						message: messages.message("noOrchestration", row.resourceGroup),
					});
				}
				return {
					auth: { apiKey: token },
					env: {
						[RESOURCE_GROUP_ENV]: row.resourceGroup,
						[API_URL_ENV]: row.apiUrl,
						[DEPLOYMENT_ENV]: deployment,
					},
					source: "Service key",
				};
			},
			signIn: async ({ person, attempt }, ctx) => {
				const before = signin.value;
				const { token, metadata } = await saveSignInCredential(
					{
						person: person as PersonId,
						attempt,
						flow: flowOf(AiCoreProvider),
						thing,
						binding: "unbound",
					},
					(credential) => ({ value: credential, metadata: signedIn(credential) }),
					ctx,
				);
				const row = { token, ...metadata, refusedAt: 0 };
				await store.put({ thing, row }, ctx);
				signin.set(row);
				if (before !== null) await secrets.remove({ thing, token: before.token }, ctx);
				await list(true, ctx).catch(() => undefined);
				return null;
			},
		};
	});
}

/** The service key a stored credential holds (pi-ai's API key credential, its key the JSON). */
function keyOf(bytes: Uint8Array): BtpServiceKey {
	const credential = JSON.parse(new TextDecoder().decode(bytes)) as { key?: string };
	if (typeof credential.key !== "string") throw new Error("aicore: the stored credential has no key");
	return parseServiceKey(credential.key);
}

/** What a finished sign-in's credential says of itself, for its row: its resource group and AI API address. */
function signedIn(credential: unknown): { resourceGroup: string; apiUrl: string } {
	const { key, env } = credential as { key?: string; env?: Record<string, string> };
	const resourceGroup = env?.[RESOURCE_GROUP_ENV];
	if (typeof key !== "string" || resourceGroup === undefined) throw new Error("aicore: not an SAP AI Core sign-in");
	return { resourceGroup, apiUrl: parseServiceKey(key).serviceurls.AI_API_URL };
}

/** The refusal of a request to a provider with no sign-in. */
function notSignedIn() {
	return invalid("args", "aicore: not signed in", { message: messages.message("notSignedIn") });
}
