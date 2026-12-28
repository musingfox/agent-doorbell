import type { AuthRequest, ConsentDescription } from "@cloudflare/workers-oauth-provider";
import type { Location, Store } from "./bell";
import { fingerprint, LOOPBACK, type Answer } from "./events";
import { answerMcp } from "./mcp";
import type { Agent, Config } from "./rules";

export interface OAuthDeps {
  config: Config;
  kv: KVNamespace;
  ctx: ExecutionContext;
  sameSecret: (a: string, b: string) => Promise<boolean>;
  locations: (userId: number) => Promise<Location[]>;
  /** Whether a passphrase attempt from `source` may succeed; counts it when it is wrong. */
  passphrase: (source: string, correct: boolean) => Promise<boolean>;
  /** `loopback` says whether this server runs on a loopback address. */
  subscribe: (agent: number, params: unknown, loopback: boolean) => Promise<Answer>;
  unsubscribe: (agent: number, params: unknown) => Promise<Answer>;
}

/** What every token carries. `owner` ties it to the passphrase it was granted under. */
interface Grant {
  agent: number;
  owner: string;
}

const HOUR_MS = 3_600_000;
const PASSPHRASE_FAILURES_PER_HOUR = 5;
const PASSPHRASE_SOURCES_KEPT = 1000;
const OURS = /^\/(mcp(\/|$)|authorize$|oauth\/(token|register)$|\.well-known\/oauth-)/;

/** An IPv6 address counts by its /64, which one subscriber usually holds whole. */
function network(address: string): string {
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("::");
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/**
 * Per address and clock hour, so a stranger can lock out only their own address, and only until the hour ends.
 * Only the latest addresses are kept: a flood of them can free earlier ones, never lock anyone out.
 */
export function createPassphraseGuard(store: Store, now: () => number) {
  return (source: string, correct: boolean): boolean => {
    const hour = Math.floor(now() / HOUR_MS);
    const seen = store.get<{ hour: number; failures: Record<string, number> }>("passphraseFailures");
    const failures = seen?.hour === hour ? seen.failures : {};
    const key = network(source);
    const count = failures[key] ?? 0;
    if (count >= PASSPHRASE_FAILURES_PER_HOUR) return false;
    if (!correct) {
      const others = Object.entries(failures).filter(([k]) => k !== key).slice(1 - PASSPHRASE_SOURCES_KEPT);
      store.put("passphraseFailures", { hour, failures: Object.fromEntries([...others, [key, count + 1]]) });
    }
    return correct;
  };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const text = (body: string, status: number) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

function consentPage(details: ConsentDescription, handle: string, agents: Agent[], problem: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Agent doorbell</title>
<h1>Let ${escape(details.clientName)} see where one agent was called?</h1>
<p>This app named itself; the name is not verified. Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p><strong>That is an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
${problem && `<p><strong>${problem}</strong></p>`}
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<fieldset><legend>Agent</legend>
${agents.map((a) => `<label><input type="radio" name="agent" value="${a.userId}" required> ${escape(a.name)}</label><br>`).join("\n")}
</fieldset>
<p><label>Owner passphrase <input type="password" name="passphrase" required></label></p>
<p><button>Allow</button></p>
</form>
`;
}

/** /mcp, the OAuth endpoints and the consent page. All of them answer 404 unless the config has a passphrase. */
export async function serveOAuth(request: Request, { config, kv, ctx, sameSecret, locations, passphrase, subscribe, unsubscribe }: OAuthDeps): Promise<Response> {
  const url = new URL(request.url);
  if (!config.mcp?.ownerPassphrase || !OURS.test(url.pathname)) return text("not found", 404);
  // The library takes http only on a loopback host, where `cf dev` runs.
  if (url.protocol !== "https:" && !LOOPBACK.test(url.hostname)) return text("Use https.", 400);
  // Its top-level code costs CPU at every start of the Worker, and most runs answer the cron or /rings.
  const { AuthorizationError, OAuthAuthorizationServer, OAuthError, OAuthResourceServer, authorizationErrorRedirect } = await import("@cloudflare/workers-oauth-provider");
  // The public address is the deployer's choice, so the issuer and resource follow the address the request came to.
  const issuer = url.origin;
  const resource = `${issuer}/mcp`;
  const env = { OAUTH_KV: kv };
  const owner = await fingerprint(config.mcp.ownerPassphrase);
  const current = (grant: Grant) => grant.owner === owner && config.agents.some((a) => a.userId === grant.agent);

  const server = new OAuthAuthorizationServer<typeof env>({
    issuer,
    resources: [resource],
    clientRegistrationEndpoint: "/oauth/register",
    tokenExchangeCallback: ({ props }) => {
      if (!current(props)) throw new OAuthError("invalid_grant", { description: "This authorization has ended." });
    },
  });
  const mcp = new OAuthResourceServer<typeof env, Grant>({
    resourceMetadata: { resource, authorization_servers: [issuer] },
    validateToken: () => async (audience, token) => {
      const valid = await server.validateToken<Grant>(audience, token, env);
      return valid && current(valid.props) ? valid : null;
    },
    handler: {
      fetch: (request, _, ctx) => {
        const { agent } = ctx.props;
        return answerMcp(request, {
          locations: () => locations(agent),
          events: config.agents.some((a) => a.userId === agent && a.wake.kind === "mcp"),
          subscribe: (params) => subscribe(agent, params, LOOPBACK.test(url.hostname)),
          unsubscribe: (params) => unsubscribe(agent, params),
        });
      },
    },
  });

  if (url.pathname === "/mcp") {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== issuer) return text("forbidden", 403);
    return mcp.fetch(request, env, ctx);
  }
  if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return mcp.fetch(request, env, ctx);
  if (url.pathname !== "/authorize") return server.fetch(request, env, ctx);
  if (request.method !== "GET" && request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });

  const oauth = server.getOAuthApi(env);
  /** The consent form with a fresh handle. A refused form comes back as one, because checking its handle used it up. */
  const page = async (authRequest: AuthRequest, status = 200, problem = "", used = new Headers()) => {
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    consent.headers.set("content-type", "text/html; charset=utf-8");
    for (const cookie of used.getSetCookie()) consent.headers.append("set-cookie", cookie);
    return new Response(consentPage(details, consent.handle, config.agents, problem), { status, headers: consent.headers });
  };
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      // The library lets a client with a secret skip PKCE; MCP does not.
      if (authRequest.codeChallengeMethod !== "S256") {
        return Response.redirect(authorizationErrorRedirect(authRequest, "invalid_request", "PKCE with S256 is required."), 302);
      }
      return page(authRequest);
    }
    const form = await request.formData().catch(() => undefined);
    if (!form) return text("Send the consent form.", 400);
    // Only the browser that opened this sign-in gets this far, so no other site can spend its tries or test a passphrase.
    const approved = await oauth.approveConsent(request, String(form.get("handle") ?? ""));
    const chosen = form.getAll("agent");
    const agent = config.agents.find((a) => String(a.userId) === chosen[0]);
    if (chosen.length !== 1 || !agent) return page(approved.request, 400, "Choose exactly one agent.", approved.headers);
    const correct = await sameSecret(String(form.get("passphrase") ?? ""), config.mcp.ownerPassphrase);
    if (!(await passphrase(request.headers.get("cf-connecting-ip") ?? "", correct))) {
      return page(approved.request, 403, "Wrong passphrase, or too many wrong ones from this address. Try again, or wait until the next full hour.", approved.headers);
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      // Per agent, so a new sign-in replaces only that agent's grant for this client.
      userId: `agent-${agent.userId}`,
      metadata: {},
      scope: [],
      props: { agent: agent.userId, owner } satisfies Grant,
    });
    approved.headers.set("location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return text(error.description, 400);
    throw error;
  }
}
