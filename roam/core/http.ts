// Zero-dependency HTTP client for SAP AI Core. Replaces the transitively-
// heavy @sap-ai-sdk / @sap-cloud-sdk stack (which broke under Bun's ESM
// analyser for omp) with plain `fetch` + a small OAuth2 client-credentials
// token cache.
//
// This module owns:
//   * OAuth2 client-credentials token fetch + in-memory cache (per-client)
//   * `GET` / `POST` helpers with `AI-Resource-Group` + `Authorization`
//   * SSE line iterator for streaming completions
//
// It has zero third-party dependencies.

import { type BtpServiceKey, parseServiceKey } from "./config.ts";

// ---------- OAuth2 -------------------------------------------------------

interface CachedToken {
  accessToken: string;
  /** Absolute epoch ms at which the token should be considered expired. */
  expiresAt: number;
}

/**
 * Client credentials OAuth2 token fetcher with in-memory cache. Cache key
 * is the full token URL + clientid so multiple keys can coexist.
 * Exported for tests.
 */
export class TokenProvider {
  private cache = new Map<string, CachedToken>();
  /** Fetches in flight per key: concurrent first calls share one. */
  private pending = new Map<string, Promise<CachedToken>>();
  /** Refresh a token this many ms before its declared expiry. */
  private readonly earlyRefreshMs = 60_000;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  constructor(now: () => number = Date.now, fetchImpl: typeof fetch = fetch) {
    this.now = now;
    this.fetchImpl = fetchImpl;
  }

  async getToken(key: BtpServiceKey): Promise<string> {
    const cacheKey = `${key.url}|${key.clientid}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt - this.earlyRefreshMs > this.now()) {
      return cached.accessToken;
    }
    let fetching = this.pending.get(cacheKey);
    if (!fetching) {
      fetching = this.fetchToken(key).finally(() => this.pending.delete(cacheKey));
      this.pending.set(cacheKey, fetching);
    }
    const fresh = await fetching;
    this.cache.set(cacheKey, fresh);
    return fresh.accessToken;
  }

  /** Force a fresh fetch on next call. Test-only helper. */
  invalidate(key: BtpServiceKey): void {
    this.cache.delete(`${key.url}|${key.clientid}`);
  }

  private async fetchToken(key: BtpServiceKey): Promise<CachedToken> {
    const tokenUrl = `${key.url.replace(/\/$/, "")}/oauth/token`;
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    const basic = Buffer.from(`${key.clientid}:${key.clientsecret}`).toString("base64");
    const res = await this.fetchImpl(tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });
    if (!res.ok) {
      const detail = await safeReadText(res);
      throw new Error(
        `OAuth token request failed ${res.status} ${res.statusText}: ${detail || "(no body)"}`,
      );
    }
    const parsed = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      token_type?: string;
    };
    if (typeof parsed.access_token !== "string" || !parsed.access_token) {
      throw new Error("OAuth token response missing access_token");
    }
    const ttlMs = (parsed.expires_in ?? 43200) * 1000;
    return {
      accessToken: parsed.access_token,
      expiresAt: this.now() + ttlMs,
    };
  }
}

// ---------- REST client --------------------------------------------------

/**
 * REST + SSE client for `${key.serviceurls.AI_API_URL}/v2/…` endpoints.
 * All AI Core REST paths hang under `/v2/`, matching the SAP SDK's
 * `getTargetUrl` behaviour.
 */
/** A host's ready token and the API address it is for. */
interface TokenAccess {
  readonly apiUrl: string;
  readonly token: string;
}

function isTokenAccess(access: BtpServiceKey | TokenAccess): access is TokenAccess {
  return typeof (access as Partial<TokenAccess>).token === "string";
}

export class AiCoreClient {
  /** The service key this client mints tokens from; none for a client given a ready token. */
  readonly key: BtpServiceKey | undefined;
  private readonly apiUrl: string;
  private readonly bearer: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private orchestrationDeploymentCache = new Map<string, string>();

  constructor(
    access: BtpServiceKey | TokenAccess,
    tokens: TokenProvider = new TokenProvider(),
    fetchImpl: typeof fetch = fetch,
  ) {
    if (isTokenAccess(access)) {
      this.key = undefined;
      this.apiUrl = access.apiUrl;
      this.bearer = async () => access.token;
    } else {
      this.key = access;
      this.apiUrl = access.serviceurls.AI_API_URL;
      this.bearer = () => tokens.getToken(access);
    }
    this.fetchImpl = fetchImpl;
  }

  /** GET `${base}/v2/${path}` with `AI-Resource-Group` header. */
  async get<T = unknown>(
    path: string,
    resourceGroup: string,
    opts: { query?: Record<string, string | undefined>; signal?: AbortSignal } = {},
  ): Promise<T> {
    const url = this.buildUrl(path, opts.query);
    const token = await this.bearer();
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "AI-Resource-Group": resourceGroup,
        Accept: "application/json",
      },
      signal: opts.signal,
    });
    if (!res.ok) {
      throw await httpError(res, `GET ${path}`);
    }
    return (await res.json()) as T;
  }

  /**
   * POST `${base}/v2/${path}` with JSON body. Returns parsed JSON.
   * For streaming responses use `postStream` instead.
   */
  async post<TReq, TRes = unknown>(
    path: string,
    resourceGroup: string,
    body: TReq,
    opts: {
      signal?: AbortSignal;
      onResponse?: (response: {
        status: number;
        headers: Record<string, string>;
      }) => void | Promise<void>;
    } = {},
  ): Promise<TRes> {
    const url = this.buildUrl(path);
    const token = await this.bearer();
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "AI-Resource-Group": resourceGroup,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    await opts.onResponse?.({
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
    });
    if (!res.ok) {
      throw await httpError(res, `POST ${path}`);
    }
    return (await res.json()) as TRes;
  }

  /**
   * POST with SSE response. Returns an async iterable of parsed JSON
   * payloads (each `data:` chunk), skipping `[DONE]`.
   */
  async postStream<TReq>(
    path: string,
    resourceGroup: string,
    body: TReq,
    opts: {
      signal?: AbortSignal;
      onResponse?: (response: {
        status: number;
        headers: Record<string, string>;
      }) => void | Promise<void>;
    } = {},
  ): Promise<AsyncIterable<unknown>> {
    const url = this.buildUrl(path);
    const token = await this.bearer();
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "AI-Resource-Group": resourceGroup,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    await opts.onResponse?.({
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
    });
    if (!res.ok) {
      throw await httpError(res, `POST ${path}`);
    }
    if (!res.body) {
      throw new Error(`POST ${path}: empty response body for SSE`);
    }
    return sseJsonIterator(res.body);
  }

  private buildUrl(path: string, query?: Record<string, string | undefined>): string {
    const base = this.apiUrl.replace(/\/$/, "");
    const cleaned = path.replace(/^\/+/, "");
    let url = `${base}/v2/${cleaned}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== "") params.append(k, v);
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }
    return url;
  }

  /**
   * Resolve the deployment id for `scenarioId=orchestration` in the given
   * resource group. Result is cached in memory; a RUNNING deployment id
   * doesn't change during a single process's lifetime.
   */
  async resolveOrchestrationDeploymentId(
    resourceGroup: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = this.orchestrationDeploymentCache.get(resourceGroup);
    if (cached) return cached;
    interface DeploymentQueryResponse {
      resources?: Array<{ id?: string; deploymentUrl?: string }>;
    }
    const result = await this.get<DeploymentQueryResponse>(
      "lm/deployments",
      resourceGroup,
      {
        query: { scenarioId: "orchestration", status: "RUNNING" },
        signal,
      },
    );
    const first = result.resources?.find(
      (d) => typeof d.id === "string" && d.id.length > 0,
    );
    if (!first?.id) {
      throw new Error(
        `No RUNNING orchestration deployment in resource group '${resourceGroup}'. ` +
          "Create one in SAP AI Launchpad or pick a different resource group via /login sap-ai-core.",
      );
    }
    this.orchestrationDeploymentCache.set(resourceGroup, first.id);
    return first.id;
  }

  /** Takes `deploymentId` as resource group `resourceGroup`'s orchestration deployment, as its host resolved it. */
  knowOrchestrationDeployment(resourceGroup: string, deploymentId: string): void {
    this.orchestrationDeploymentCache.set(resourceGroup, deploymentId);
  }

  /** Test helper: invalidate the deployment cache. */
  _invalidateDeploymentCache(): void {
    this.orchestrationDeploymentCache.clear();
  }
}

/**
 * The client for one model request. A host that mints tokens itself (Pi Roam's server) passes the token as `apiKey`
 * and its API address as `PI_SAP_AICORE_API_URL`; otherwise `apiKey` is the service key JSON and the client mints.
 * A host that resolved the group's orchestration deployment passes it as `PI_SAP_AICORE_ORCHESTRATION_DEPLOYMENT`.
 */
export function requestClient(
  options: { apiKey?: string; env?: Record<string, string> } | undefined,
  fetchImpl: typeof fetch = fetch,
): AiCoreClient {
  if (!options?.apiKey) throw new Error("SAP AI Core: no credential resolved");
  const apiUrl = options.env?.PI_SAP_AICORE_API_URL;
  const client = apiUrl
    ? new AiCoreClient({ apiUrl, token: options.apiKey }, undefined, fetchImpl)
    : new AiCoreClient(parseServiceKey(options.apiKey), new TokenProvider(Date.now, fetchImpl), fetchImpl);
  const group = options.env?.PI_SAP_AICORE_RESOURCE_GROUP;
  const deployment = options.env?.PI_SAP_AICORE_ORCHESTRATION_DEPLOYMENT;
  if (group && deployment) client.knowOrchestrationDeployment(group, deployment);
  return client;
}

// ---------- SSE decoder --------------------------------------------------

/**
 * Turn a `ReadableStream<Uint8Array>` of SSE bytes into an async iterable of
 * parsed JSON payloads. Follows the standard `data: …\n\n` framing and stops
 * at `data: [DONE]`.
 */
export async function* sseJsonIterator(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Split on any line ending (SSE allows \n, \r\n, \r).
      let idx: number;
      while ((idx = buffer.search(/\r\n|\n|\r/)) !== -1) {
        const line = buffer.slice(0, idx);
        const consumed = idx + (buffer.slice(idx).startsWith("\r\n") ? 2 : 1);
        buffer = buffer.slice(consumed);
        if (line === "") continue; // event separator; individual `data:` frames already yielded
        if (line.startsWith(":")) continue; // comment / keep-alive
        if (!line.startsWith("data:")) continue; // ignore `event:` / `id:` / …
        const payload = line.slice(5).replace(/^\s/, "");
        if (payload === "[DONE]") return;
        try {
          yield JSON.parse(payload);
        } catch (err) {
          throw new Error(
            `SSE: unparsable JSON payload: ${(err as Error).message}`,
          );
        }
      }
    }
    // Flush trailing chunk (no terminating newline).
    const rest = buffer.trim();
    if (rest.startsWith("data:")) {
      const payload = rest.slice(5).replace(/^\s/, "");
      if (payload && payload !== "[DONE]") {
        try {
          yield JSON.parse(payload);
        } catch (err) {
          throw new Error(
            `SSE: unparsable trailing JSON payload: ${(err as Error).message}`,
          );
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// ---------- error handling ----------------------------------------------

async function httpError(res: Response, ctx: string): Promise<Error> {
  const body = await safeReadText(res);
  const err: Error & { status?: number; response?: string } = new Error(
    `${ctx} failed ${res.status} ${res.statusText}${body ? `: ${body}` : ""}`,
  );
  err.status = res.status;
  err.response = body;
  return err;
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 2048);
  } catch {
    return "";
  }
}
