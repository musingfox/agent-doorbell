import { expect, spyOn, test } from "bun:test";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import type { Location } from "../src/bell";
import { createPassphraseGuard, serveOAuth } from "../src/oauth";
import type { Config } from "../src/rules";

const SITE = "https://doorbell.test", MCP = `${SITE}/mcp`, CALLBACK = "http://127.0.0.1:4567/callback";
const PASSPHRASE = "made-up owner passphrase", WRONG = "made-up wrong guess";
const GROK = 2, MUSE = 3;
const config: Config = {
  site: "https://zulip.test", botEmail: "bell@zulip.test", humans: [1], maxAgentTurns: 6, maxWakesPerHour: 20,
  agents: [
    { name: "Grok", userId: GROK, wake: { kind: "webhook", url: "https://grok.test/hook", key: "grok-key" } },
    { name: "Muse", userId: MUSE, wake: { kind: "poll", token: "muse-token" } },
  ],
  mcp: { ownerPassphrase: PASSPHRASE },
};
const ring = (message_id: number): Location => ({ channel: "team", topic: "t", message_id, sender_id: 1, sender_is_human: true });

const logs: string[] = [];
for (const level of ["log", "info", "warn", "error"] as const) {
  spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
}

function fakeKv() {
  const data = new Map<string, { value: string; metadata?: unknown }>();
  return {
    async get(key: string, type?: string | { type?: string }) {
      const value = data.get(key)?.value;
      if (value === undefined) return null;
      return (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string, options?: { metadata?: unknown }) {
      data.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      const keys = [...data].filter(([name]) => name.startsWith(prefix)).map(([name, { metadata }]) => ({ name, metadata }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}

function harness(start: Config = config) {
  let current = start, clock = 0;
  const kv = fakeKv(), state = new Map<string, any>();
  const store = { get: <T>(k: string) => state.get(k) as T | undefined, put: (k: string, v: unknown) => void state.set(k, v) };
  const guard = createPassphraseGuard(store, () => clock);
  const rings = new Map([[GROK, [ring(12), ring(11)]], [MUSE, [ring(13)]]]);
  const fetch = (input: string | URL | Request, init?: RequestInit) =>
    serveOAuth(new Request(input, init), {
      config: current,
      kv,
      ctx: { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
      sameSecret: async (a, b) => {
        const [x, y] = [a, b].map((s) => createHash("sha256").update(s).digest());
        return timingSafeEqual(x!, y!);
      },
      locations: async (userId) => rings.get(userId) ?? [],
      passphrase: async (source, correct) => guard(source, correct),
    });
  return { fetch, setConfig: (c: Config) => (current = c), advance: (ms: number) => (clock += ms) };
}
type Harness = ReturnType<typeof harness>;

async function register(h: Harness, client_name = "Made-up client") {
  const res = await h.fetch(`${SITE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name, redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as any).client_id as string;
}

/** Opens the consent page the way a browser follows the client's link. */
async function consent(h: Harness, clientId: string, over: Record<string, string | undefined> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "made-up-state", resource: MCP,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", ...over,
  };
  const page = await h.fetch(`${SITE}/authorize?${new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined))}`);
  return opened(page, verifier, clientId);
}

/** The consent form in `page`, which is also what a refused form comes back as. */
async function opened(page: Response, verifier: string, clientId: string) {
  const html = await page.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { page, html, verifier, clientId, handle, cookie };
}
type Consent = Awaited<ReturnType<typeof consent>>;

function submit(h: Harness, c: Consent, { passphrase = PASSPHRASE, agents = [String(GROK)], from = "192.0.2.1" } = {}) {
  const form = new URLSearchParams({ handle: c.handle, passphrase });
  for (const agent of agents) form.append("agent", agent);
  return h.fetch(`${SITE}/authorize`, { method: "POST", headers: { cookie: c.cookie, "cf-connecting-ip": from }, body: form });
}

async function token(h: Harness, params: Record<string, string>) {
  const res = await h.fetch(`${SITE}/oauth/token`, { method: "POST", body: new URLSearchParams(params) });
  return { status: res.status, body: (await res.json()) as any };
}

async function codeFor(h: Harness, c: Consent) {
  const location = new URL((await submit(h, c)).headers.get("location")!);
  expect([location.origin + location.pathname, location.searchParams.get("state"), location.searchParams.get("iss")]).toEqual([CALLBACK, "made-up-state", SITE]);
  return location.searchParams.get("code")!;
}

async function authorize(h: Harness, agent = GROK, clientId?: string) {
  const c = await consent(h, clientId ?? (await register(h)));
  const location = new URL((await submit(h, c, { agents: [String(agent)] })).headers.get("location")!);
  const code = location.searchParams.get("code")!;
  const { body } = await token(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier, resource: MCP });
  return { ...body, clientId: c.clientId } as { access_token: string; refresh_token: string; clientId: string };
}

const refresh = (h: Harness, t: { refresh_token: string; clientId: string }) =>
  token(h, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: t.clientId });

async function rpc(h: Harness, accessToken: string | undefined, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, version = "2026-07-28") {
  const res = await h.fetch(MCP, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
      "mcp-protocol-version": version,
      "mcp-method": method,
      ...(typeof params.name === "string" && { "mcp-name": params.name }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version } } }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json().catch(() => undefined)) as any };
}

async function listRings(h: Harness, accessToken: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpc(h, accessToken, "tools/call", { name: "list_rings", arguments: args });
  expect(status).toBe(200);
  return JSON.parse(body.result.content[0].text);
}

test("without a passphrase in the config, /mcp and the OAuth paths answer 404", async () => {
  const { mcp, ...plain } = config;
  const paths = ["/mcp", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/authorize", "/oauth/token", "/oauth/register"];
  // The config is parsed JSON, so a misspelled field gets past its type.
  for (const settings of [plain, { ...plain, mcp: {} } as Config, { ...plain, mcp: { ownerPassphrase: "" } }]) {
    const h = harness(settings);
    for (const path of paths) {
      for (const method of ["GET", "POST"]) expect([path, (await h.fetch(SITE + path, { method })).status]).toEqual([path, 404]);
    }
  }
});

/** The official client's first connection, with the owner approving in place of a browser. */
async function signIn(h: Harness, mode: VersionNegotiationMode) {
  let info: any, tokens: any, discovery: any, verifier = "", authorizationUrl: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: "Made-up client", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    clientInformation: () => info,
    saveClientInformation: (i) => void (info = i),
    tokens: () => tokens,
    saveTokens: (t) => void (tokens = t),
    redirectToAuthorization: (url) => void (authorizationUrl = url),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
    saveDiscoveryState: (d) => void (discovery = d),
    discoveryState: () => discovery,
  };
  const transport = () => new StreamableHTTPClientTransport(new URL(MCP), { authProvider: provider, fetch: h.fetch });
  const client = new Client({ name: "made-up-client", version: "0.0.0" }, { versionNegotiation: { mode } });
  await expect(client.connect(transport())).rejects.toBeInstanceOf(UnauthorizedError);

  const page = await h.fetch(authorizationUrl!);
  const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)![1]!;
  const cookie = page.headers.getSetCookie().map((s) => s.split(";")[0]).join("; ");
  const callback = new URL((await submit(h, { handle, cookie } as Consent)).headers.get("location")!);
  const signedIn = transport();
  await signedIn.finishAuth(callback.searchParams);
  await client.connect(signedIn);
  return client;
}

for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
  test(`an MCP client signs in through the owner's consent and lists its agent's rings (${JSON.stringify(mode)})`, async () => {
    const client = await signIn(harness(), mode);
    expect((await client.listTools()).tools.map((t) => [t.name, t.inputSchema])).toEqual([["list_rings", { type: "object", properties: {} }]]);
    const result: any = await client.callTool({ name: "list_rings", arguments: {} });
    expect(JSON.parse(result.content[0].text)).toEqual([ring(12), ring(11)]);
  });
}

test("an unknown method is -32601 in both eras, with the HTTP status each transport asks for", async () => {
  const h = harness();
  const { access_token } = await authorize(h);
  const modern = await rpc(h, access_token, "resources/list");
  expect([modern.status, modern.body.error.code]).toEqual([404, -32601]);
  const legacy = await signIn(h, "legacy");
  await expect(legacy.request({ method: "resources/list", params: {} })).rejects.toMatchObject({ code: -32601 });
});

test("an unauthenticated call is pointed at the metadata that leads to the sign-in", async () => {
  const h = harness();
  for (const accessToken of [undefined, "made-up-token"]) {
    const { status, headers } = await rpc(h, accessToken, "tools/list");
    expect(status).toBe(401);
    expect(headers.get("www-authenticate")).toContain(`resource_metadata="${SITE}/.well-known/oauth-protected-resource/mcp"`);
  }
  const resource: any = await (await h.fetch(`${SITE}/.well-known/oauth-protected-resource/mcp`)).json();
  expect([resource.resource, resource.authorization_servers]).toEqual([MCP, [SITE]]);
  const server: any = await (await h.fetch(`${SITE}/.well-known/oauth-authorization-server`)).json();
  expect(server).toMatchObject({
    issuer: SITE,
    authorization_endpoint: `${SITE}/authorize`,
    registration_endpoint: `${SITE}/oauth/register`,
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  });
});

test("a token for one agent reads that agent's rings only, whatever the call asks for", async () => {
  const h = harness();
  const grok = await authorize(h, GROK);
  const muse = await authorize(h, MUSE);
  expect(await listRings(h, grok.access_token)).toEqual([ring(12), ring(11)]);
  expect(await listRings(h, grok.access_token, { agent: MUSE, userId: MUSE })).toEqual([ring(12), ring(11)]);
  expect(await listRings(h, muse.access_token)).toEqual([ring(13)]);
});

test("the consent page names the client and where access goes, escaped, and cannot be framed", async () => {
  const h = harness();
  const c = await consent(h, await register(h, `<img src=x onerror="alert(1)">`));
  expect(c.page.status).toBe(200);
  expect(c.html).not.toContain("<img");
  expect(c.html).toContain("&#60;img src=x onerror=&#34;alert(1)&#34;&#62;");
  expect(c.html).toContain("127.0.0.1");
  expect(c.html.match(/type="radio" name="agent"/g)?.length).toBe(2);
  expect(c.page.headers.get("x-frame-options")).toBe("DENY");
  expect(c.page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
});

test("the owner must choose exactly one agent that is in the config", async () => {
  const h = harness();
  let c = await consent(h, await register(h));
  for (const agents of [[], [String(GROK), String(MUSE)], ["99"]]) {
    const res = await submit(h, c, { agents });
    expect([res.status, res.headers.get("location")]).toEqual([400, null]);
    c = await opened(res, c.verifier, c.clientId);
  }
  expect(await codeFor(h, c)).toBeTruthy();
});

test("a wrong passphrase issues no code, the owner can try again in the same sign-in, and neither passphrase reaches the log", async () => {
  const h = harness();
  const c = await consent(h, await register(h));
  const res = await submit(h, c, { passphrase: WRONG });
  expect([res.status, res.headers.get("location")]).toEqual([403, null]);
  const again = await opened(res, c.verifier, c.clientId);
  expect((await submit(h, c)).status).toBe(400);
  expect(await codeFor(h, again)).toBeTruthy();
  expect(logs.join("\n")).not.toContain(WRONG);
  expect(logs.join("\n")).not.toContain(PASSPHRASE);
});

test("wrong passphrases lock out their address only, and only until the next hour", async () => {
  const h = harness();
  const clientId = await register(h);
  for (let i = 0; i < 5; i++) expect((await submit(h, await consent(h, clientId), { passphrase: WRONG, from: "192.0.2.66" })).status).toBe(403);
  expect((await submit(h, await consent(h, clientId), { from: "192.0.2.66" })).status).toBe(403);
  expect((await submit(h, await consent(h, clientId), { from: "198.51.100.7" })).status).toBe(302);
  h.advance(3_600_000);
  expect((await submit(h, await consent(h, clientId), { from: "192.0.2.66" })).status).toBe(302);
});

test("only a form with this browser's consent handle reaches the passphrase check", async () => {
  const h = harness();
  const c = await consent(h, await register(h));
  const from = "192.0.2.66";
  for (let i = 0; i < 6; i++) {
    const crossSite = await submit(h, { ...c, cookie: "" }, { passphrase: WRONG, from });
    expect([crossSite.status, crossSite.headers.get("location")]).toEqual([400, null]);
  }
  const answers = [];
  for (const passphrase of [PASSPHRASE, WRONG]) {
    const res = await submit(h, { ...c, handle: "", cookie: "" }, { passphrase, from });
    answers.push([res.status, await res.text()]);
  }
  expect(answers[0]).toEqual(answers[1]!);
  expect((await submit(h, c, { from })).status).toBe(302);
});

test("wrong passphrases from one IPv6 /64 count together", async () => {
  const h = harness();
  const clientId = await register(h);
  for (let i = 1; i <= 5; i++) expect((await submit(h, await consent(h, clientId), { passphrase: WRONG, from: `2001:db8:1:2::${i}` })).status).toBe(403);
  expect((await submit(h, await consent(h, clientId), { from: "2001:0db8:0001:0002:ffff:0:0:9" })).status).toBe(403);
  expect((await submit(h, await consent(h, clientId), { from: "2001:db8:1:3::1" })).status).toBe(302);
});

test("the stored count of wrong passphrases stays small however many addresses guess", () => {
  const state = new Map<string, unknown>();
  const guard = createPassphraseGuard({ get: <T>(k: string) => state.get(k) as T | undefined, put: (k, v) => void state.set(k, v) }, () => 0);
  for (let i = 0; i < 5000; i++) guard(`198.51.${i >> 8}.${i & 255}`, false);
  expect(JSON.stringify(state.get("passphraseFailures")).length).toBeLessThan(64_000);
  expect(guard("192.0.2.1", true)).toBe(true);
});

test("a request for another resource gets neither a consent page nor a token", async () => {
  const h = harness();
  const clientId = await register(h);
  const elsewhere = await consent(h, clientId, { resource: "https://other.test/mcp" });
  expect(elsewhere.handle).toBe("");
  expect(new URL(elsewhere.page.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");

  const c = await consent(h, clientId);
  const code = await codeFor(h, c);
  const { status, body } = await token(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: c.verifier, resource: "https://other.test/mcp" });
  expect([status, body.error]).toEqual([400, "invalid_target"]);
});

test("a client without PKCE gets neither a consent page nor a token", async () => {
  const h = harness();
  const clientId = await register(h);
  const plain = await consent(h, clientId, { code_challenge: undefined, code_challenge_method: undefined });
  expect(plain.handle).toBe("");
  expect(new URL(plain.page.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

  const c = await consent(h, clientId);
  const code = await codeFor(h, c);
  const { status, body } = await token(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, resource: MCP });
  expect([status, body.access_token]).toEqual([400, undefined]);
});

test("a client with a secret must use PKCE too", async () => {
  const h = harness();
  const res = await h.fetch(`${SITE}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Made-up confidential client", redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic" }),
  });
  const { client_id, client_secret } = (await res.json()) as any;
  expect(client_secret).toBeTruthy();
  const plain = await consent(h, client_id, { code_challenge: undefined, code_challenge_method: undefined });
  expect(plain.handle).toBe("");
  expect(new URL(plain.page.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
});

test("one client keeps a sign-in per agent, and signing an agent in again replaces only its own", async () => {
  const h = harness();
  const clientId = await register(h);
  const grok = await authorize(h, GROK, clientId);
  const muse = await authorize(h, MUSE, clientId);
  expect(await listRings(h, grok.access_token)).toEqual([ring(12), ring(11)]);
  expect(await listRings(h, muse.access_token)).toEqual([ring(13)]);
  const again = await authorize(h, GROK, clientId);
  expect((await rpc(h, grok.access_token, "tools/list")).status).toBe(401);
  expect(await listRings(h, again.access_token)).toEqual([ring(12), ring(11)]);
  expect(await listRings(h, muse.access_token)).toEqual([ring(13)]);
});

test("a plain http request to a public address fails on no path", async () => {
  const h = harness();
  for (const path of ["/", "/rings/made-up-token", "/elsewhere"]) expect([path, (await h.fetch(`http://doorbell.test${path}`)).status]).toEqual([path, 404]);
  const ours = [["/mcp", "POST"], ["/authorize", "GET"], ["/oauth/token", "POST"], ["/oauth/register", "POST"], ["/.well-known/oauth-authorization-server", "GET"], ["/.well-known/oauth-protected-resource/mcp", "GET"]];
  for (const [path, method] of ours) expect([path, (await h.fetch(`http://doorbell.test${path}`, { method })).status]).toEqual([path, 400]);
});

test("the consent page answers only GET and a form POST", async () => {
  const h = harness();
  const c = await consent(h, await register(h));
  for (const method of ["HEAD", "PUT", "DELETE"]) expect([method, (await h.fetch(`${SITE}/authorize`, { method, headers: { cookie: c.cookie } })).status]).toEqual([method, 405]);
  const json = await h.fetch(`${SITE}/authorize`, { method: "POST", headers: { cookie: c.cookie, "content-type": "application/json" }, body: JSON.stringify({ handle: c.handle }) });
  expect(json.status).toBe(400);
  expect(await codeFor(h, c)).toBeTruthy();
});

test("removing an agent from the config ends its tokens at once", async () => {
  const h = harness();
  const grok = await authorize(h, GROK);
  const muse = await authorize(h, MUSE);
  h.setConfig({ ...config, agents: config.agents.filter((a) => a.userId !== GROK) });
  expect((await rpc(h, grok.access_token, "tools/call", { name: "list_rings", arguments: {} })).status).toBe(401);
  expect((await refresh(h, grok)).body.error).toBe("invalid_grant");
  expect(await listRings(h, muse.access_token)).toEqual([ring(13)]);
});

test("changing the passphrase ends every authorization", async () => {
  const h = harness();
  const grants = [await authorize(h, GROK), await authorize(h, MUSE)];
  h.setConfig({ ...config, mcp: { ownerPassphrase: "another made-up passphrase" } });
  for (const t of grants) {
    expect((await rpc(h, t.access_token, "tools/list")).status).toBe(401);
    expect((await refresh(h, t)).body.error).toBe("invalid_grant");
  }
});

test("refresh tokens rotate, and a used one stops working", async () => {
  const h = harness();
  const first = await authorize(h);
  const second = { ...(await refresh(h, first)).body, clientId: first.clientId };
  expect(second.refresh_token).not.toBe(first.refresh_token);
  expect(await listRings(h, second.access_token)).toEqual([ring(12), ring(11)]);
  expect((await refresh(h, second)).status).toBe(200);
  expect((await refresh(h, first)).body.error).toBe("invalid_grant");
});

test("a page on another origin cannot call the MCP endpoint", async () => {
  const h = harness();
  const { access_token } = await authorize(h);
  expect((await rpc(h, access_token, "tools/list", {}, { origin: "https://evil.test" })).status).toBe(403);
  expect((await rpc(h, undefined, "tools/list", {}, { origin: "https://evil.test" })).status).toBe(403);
  expect((await rpc(h, access_token, "tools/list", {}, { origin: SITE })).status).toBe(200);
  expect((await rpc(h, access_token, "tools/list")).status).toBe(200);
});

test("the MCP endpoint answers 2026-07-28 discovery and refuses what it does not speak", async () => {
  const h = harness();
  const { access_token } = await authorize(h);
  const discover = await rpc(h, access_token, "server/discover");
  expect([discover.headers.get("content-type")?.split(";")[0], discover.body.result.resultType, discover.body.result.capabilities]).toEqual(["application/json", "complete", { tools: {} }]);
  expect(discover.body.result.supportedVersions).toContain("2026-07-28");
  const mismatch = await rpc(h, access_token, "tools/list", {}, { "mcp-method": "tools/call" });
  expect([mismatch.status, mismatch.body.error.code]).toEqual([400, -32020]);
  const old = await rpc(h, access_token, "tools/list", {}, {}, "1900-01-01");
  expect([old.status, old.body.error.code, old.body.error.data.supported]).toEqual([400, -32022, expect.arrayContaining(["2026-07-28"])]);
  const unknown = await rpc(h, access_token, "resources/list");
  expect([unknown.status, unknown.body.error.code]).toEqual([404, -32601]);
  const get = await h.fetch(MCP, { headers: { authorization: `Bearer ${access_token}` } });
  expect(get.status).toBe(405);
});

test("tokens, passphrases and codes never reach the log", async () => {
  const h = harness();
  const c = await consent(h, await register(h));
  const again = await opened(await submit(h, c, { passphrase: WRONG }), c.verifier, c.clientId);
  const code = await codeFor(h, again);
  const { body } = await token(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: c.clientId, code_verifier: c.verifier, resource: MCP });
  await refresh(h, { ...body, clientId: c.clientId });
  await refresh(h, { ...body, clientId: c.clientId });
  await rpc(h, body.access_token, "tools/list");
  for (const secret of [PASSPHRASE, WRONG, c.handle, again.handle, code, body.access_token, body.refresh_token]) expect(logs.join("\n")).not.toContain(secret);
});
