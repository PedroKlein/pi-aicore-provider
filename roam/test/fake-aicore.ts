// A fake SAP AI Core on a loopback port, for tests and a lab Pi: the OAuth token endpoint, resource groups,
// deployments, the orchestration model list and a streaming completion that answers `answer`. Records every request.
// Run it alone (`node roam/test/fake-aicore.ts`) to get a service key file for a lab Pi.

import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One request the fake saw: method, path with query, its bearer and resource group. */
export type Seen = { method: string; path: string; authorization: string; group: string };

/** A running fake: its service key (JSON-able), what it saw, and how to stop it. */
export type FakeAiCore = {
	readonly key: { clientid: string; clientsecret: string; url: string; serviceurls: { AI_API_URL: string } };
	readonly seen: Seen[];
	close(): Promise<void>;
};

/** The secret the fake's token endpoint takes; any other is refused (401). */
export const FAKE_SECRET = "fake-secret";

const MODELS = {
	count: 1,
	resources: [
		{
			model: "anthropic--claude-4.5-sonnet",
			executableId: "aws-bedrock",
			displayName: "Claude 4.5 Sonnet",
			provider: "anthropic",
			allowedScenarios: [{ executableId: "orchestration", scenarioId: "orchestration" }],
			versions: [
				{
					name: "1",
					isLatest: true,
					deprecated: false,
					contextLength: 200000,
					inputTypes: ["text", "image"],
					capabilities: ["tools"],
					streamingSupported: true,
					cost: [{ inputCost: "0.003" }, { outputCost: "0.015" }],
				},
			],
		},
	],
};

/** Starts the fake; `groups`: its resource groups, those in `orchestration` running orchestration. */
export async function startFakeAiCore(
	options: { answer?: string; groups?: string[]; orchestration?: string[] } = {},
): Promise<FakeAiCore> {
	const { answer = "ok from AI Core", groups = ["default", "team"], orchestration = ["default"] } = options;
	const seen: Seen[] = [];
	let issued = 0;
	const server = createServer((request, response) => {
		void handle(request, response);
	});
	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		const url = new URL(request.url ?? "/", "http://fake");
		const group = String(request.headers["ai-resource-group"] ?? "");
		seen.push({
			method: request.method ?? "",
			path: url.pathname + url.search,
			authorization: String(request.headers.authorization ?? ""),
			group,
		});
		for await (const _ of request) {
			// The body is read and dropped.
		}
		const json = (status: number, body: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		};
		if (url.pathname === "/oauth/token") {
			const basic = Buffer.from(String(request.headers.authorization ?? "").slice(6), "base64").toString();
			if (basic !== `fake-client:${FAKE_SECRET}`) return json(401, { error: "invalid_client" });
			issued++;
			return json(200, { access_token: `token-${issued}`, expires_in: 3600 });
		}
		if (!String(request.headers.authorization ?? "").startsWith("Bearer token-")) return json(401, {});
		if (url.pathname === "/v2/admin/resourceGroups") {
			return json(200, { resources: groups.map((id) => ({ resourceGroupId: id, status: "PROVISIONED" })) });
		}
		if (url.pathname === "/v2/lm/deployments") {
			const wanted = url.searchParams.get("scenarioId") === "orchestration";
			const runs = orchestration.includes(group);
			return json(200, { resources: wanted && runs ? [{ id: `orch-${group}` }] : [] });
		}
		if (url.pathname === "/v2/lm/scenarios/foundation-models/models") return json(200, MODELS);
		if (url.pathname.endsWith("/v2/completion")) {
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (body: unknown) => response.write(`data: ${JSON.stringify(body)}\n\n`);
			chunk({ request_id: "r1", final_result: { choices: [{ index: 0, delta: { content: answer } }] } });
			chunk({
				request_id: "r1",
				final_result: {
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
				},
			});
			response.end("data: [DONE]\n\n");
			return undefined;
		}
		return json(404, {});
	};
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		key: { clientid: "fake-client", clientsecret: FAKE_SECRET, url: base, serviceurls: { AI_API_URL: base } },
		seen,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

if (import.meta.main) {
	const fake = await startFakeAiCore();
	const file = "/tmp/fake-aicore-key.json";
	writeFileSync(file, JSON.stringify(fake.key));
	process.stdout.write(`fake AI Core at ${fake.key.url}; service key in ${file}\n`);
}
