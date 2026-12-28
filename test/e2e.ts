// Against the local dev server: the official MCP client signs in through the consent page and subscribes
// to Researcher's mentions with webhook delivery, a fake Zulip mentions agents, the cron run sends the event,
// and a receiver written from OpenAI's MCP Events page checks the challenge and every signature with the
// `standardwebhooks` package. Run it with `bun test/e2e.ts`.
// Everything is made up and lives in a temporary directory that is removed at the end.
import { deepStrictEqual } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { Webhook } from "standardwebhooks";

const HUMAN = 1001, RESEARCHER = 2001, WRITER = 2002;
const PASSPHRASE = "made-up e2e passphrase";
const CALLBACK = "http://127.0.0.1:1/callback";
const SECRETS = [0, 1].map(() => `whsec_${randomBytes(32).toString("base64")}`);
const mention = (id: number, agent: number) => ({
  id, type: "stream", sender_id: HUMAN, subject: "made-up topic", stream_id: 5, display_recipient: "made-up-channel", timestamp: 1_800_000_000 + id,
  content: `<span class="user-mention" data-user-id="${agent}">@agent</span> made-up question`,
});
const location = (message_id: number) => ({ channel: "made-up-channel", topic: "made-up topic", message_id, sender_id: HUMAN, sender_is_human: true });

function deadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms))]);
}

/** Promises that settle when something arrives, by name. */
function arrivals() {
  const waiting = new Map<string, () => void>(), seen = new Set<string>();
  return {
    arrived(name: string) {
      seen.add(name);
      waiting.get(name)?.();
    },
    wait: (name: string) => (seen.has(name) ? Promise.resolve() : new Promise<void>((resolve) => waiting.set(name, resolve))),
  };
}

const reactions = arrivals();
const messages: ReturnType<typeof mention>[] = [];
let pending: ReturnType<typeof mention>[] = [], eventId = 0;
const zulip = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url), ok = (body: object) => Response.json({ result: "success", ...body });
    if (url.pathname.endsWith("/register")) return ok({ queue_id: "made-up-queue", last_event_id: 0, event_queue_longpoll_timeout_seconds: 2 });
    if (url.pathname.endsWith("/events")) {
      if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
      const events = pending.map((message) => ({ id: ++eventId, type: "message", message }));
      pending = [];
      return ok({ events: events.length ? events : [{ id: ++eventId, type: "heartbeat" }] });
    }
    if (url.pathname.endsWith("/reactions")) {
      reactions.arrived(`${url.pathname.split("/").at(-2)} ${(await request.formData()).get("emoji_name")}`);
      return ok({});
    }
    const anchor = url.searchParams.get("anchor");
    return ok({ messages: anchor === "newest" ? [] : messages.filter((m) => m.id <= Number(anchor)) });
  },
});
function say(message: ReturnType<typeof mention>) {
  messages.push(message);
  pending.push(message);
}

/** The callback: answers only requests that one of the secrets signed, and remembers which signed each. */
const received: { headers: Record<string, string>; body: any; signedBy: number[] }[] = [];
const deliveries = arrivals();
const receiver = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const raw = await request.text(), headers = Object.fromEntries(request.headers);
    const signedBy = SECRETS.flatMap((secret, i) => {
      try {
        new Webhook(secret).verify(raw, headers);
        return [i];
      } catch {
        return [];
      }
    });
    if (request.method !== "POST" || new URL(request.url).pathname !== "/made-up-callback" || signedBy.length === 0) return new Response(null, { status: 401 });
    const body = JSON.parse(raw);
    received.push({ headers, body, signedBy });
    deliveries.arrived(String(received.length));
    return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
  },
});
const callbackUrl = `http://127.0.0.1:${receiver.port}/made-up-callback`;

const config = {
  site: `http://127.0.0.1:${zulip.port}`, botEmail: "doorbell-bot@example.test", humans: [HUMAN], maxAgentTurns: 6, maxWakesPerHour: 20,
  agents: [
    { name: "Researcher", userId: RESEARCHER, wake: { kind: "mcp" } },
    { name: "Writer", userId: WRITER, wake: { kind: "poll", token: "made-up-poll-token-writer" } },
  ],
  mcp: { ownerPassphrase: PASSPHRASE, callbackHosts: ["127.0.0.1"] },
};

const dir = await mkdtemp(join(tmpdir(), "doorbell-e2e-"));
await writeFile(join(dir, "env"), `CONFIG='${JSON.stringify(config)}'\nZULIP_BOT_KEY=made-up-key\n`);
const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = free.port;
free.stop(true);
const base = `http://127.0.0.1:${port}`;
const dev = Bun.spawn(
  ["bunx", "cf", "dev", "--", "--ip", "127.0.0.1", "--port", String(port), "--env-file", join(dir, "env"), "--persist-to", join(dir, "state"), "--show-interactive-dev-session=false"],
  {
    stdout: Bun.file(join(dir, "dev.log")),
    stderr: "inherit",
    env: { ...process.env, WRANGLER_REGISTRY_PATH: join(dir, "registry"), WRANGLER_LOG_PATH: join(dir, "logs"), WRANGLER_SEND_METRICS: "false" },
  },
);

async function started() {
  for (;;) {
    const status = await fetch(base).then((r) => r.status, () => 0);
    if (status === 404) return;
    if (dev.exitCode !== null) throw new Error(`dev server exited: ${await Bun.file(join(dir, "dev.log")).text()}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The client's whole first connection, with the owner approving in place of a browser. */
async function signIn(agent: number, mode: VersionNegotiationMode, extensions: EventsClientExtension[] = []): Promise<Client> {
  let info: any, tokens: any, discovery: any, verifier = "", authorizationUrl: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: { client_name: "Made-up e2e client", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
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
  const transport = () => new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  const client = new Client({ name: "made-up-e2e-client", version: "0.0.0" }, { versionNegotiation: { mode }, extensions });
  const refused = await client.connect(transport()).then(() => undefined, (error) => error);
  if (!(refused instanceof UnauthorizedError)) throw new Error(`expected a sign-in, got ${refused}`);

  const page = await fetch(authorizationUrl!);
  const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)?.[1];
  if (!handle) throw new Error(`no consent form: ${page.status}`);
  const form = new URLSearchParams({ handle, passphrase: PASSPHRASE, agent: String(agent) });
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const approved = await fetch(`${base}/authorize`, { method: "POST", headers: { cookie }, body: form, redirect: "manual" });
  const callback = new URL(approved.headers.get("location") ?? "");
  deepStrictEqual(callback.searchParams.get("iss"), base);

  const signedIn = transport();
  await signedIn.finishAuth(callback.searchParams);
  await client.connect(signedIn);
  return client;
}

/** A client that subscribes Researcher's mentions to the receiver, signing with SECRETS[secret]. */
async function subscriber(secret: number) {
  const events = new EventsClientExtension({ webhook: { url: callbackUrl, secretProvider: () => SECRETS[secret]! } });
  const client = await signIn(RESEARCHER, { pin: "2026-07-28" }, [events]);
  deepStrictEqual((await events.list()).events.map((e) => e.name), ["mention.created"]);
  return { client, subscription: await events.subscribe({ name: "mention.created" }) };
}

async function listRings(client: Client) {
  const result: any = await client.callTool({ name: "list_rings", arguments: {} });
  return JSON.parse(result.content[0].text);
}

let failed = false;
try {
  await deadline(started(), 90_000, "the dev server");

  const first = await subscriber(0);
  deepStrictEqual([received.length, received[0]?.body.type, received[0]?.signedBy], [1, "verification", [0]]);
  const subscriptionId = received[0]!.headers["x-mcp-subscription-id"];
  console.log(`subscribed: the callback answered a challenge signed with the subscription's secret, for ${subscriptionId}`);
  const second = await subscriber(1);
  deepStrictEqual(received.length, 1);
  console.log("renewed with a new secret from a second sign-in, without a second challenge");

  fetch(`${base}/cdn-cgi/local/scheduled`).catch(() => {});
  say(mention(101, RESEARCHER));
  await deadline(reactions.wait("101 bell"), 60_000, "the bell for Researcher");
  const [event] = received.slice(1);
  deepStrictEqual(received.length, 2);
  deepStrictEqual(event!.body, { eventId: `mention_101_${RESEARCHER}`, name: "mention.created", timestamp: new Date(1_800_000_101_000).toISOString(), data: location(101), cursor: null });
  deepStrictEqual([event!.headers["webhook-id"], event!.headers["x-mcp-subscription-id"], event!.signedBy], [`mention_101_${RESEARCHER}`, subscriptionId, [0, 1]]);
  console.log("one event for one subscription, signed with the old and the new secret, with the location only");
  deepStrictEqual(await listRings(first.client), [location(101)]);

  say(mention(102, WRITER));
  await deadline(reactions.wait("102 bell"), 60_000, "the bell for Writer");
  deepStrictEqual(received.length, 2);
  console.log("Writer's mention was not sent to Researcher's subscription");

  for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
    deepStrictEqual(await listRings(await signIn(RESEARCHER, mode)), [location(101)]);
    const events = new EventsClientExtension();
    const writer = await signIn(WRITER, mode, typeof mode === "object" ? [events] : []);
    deepStrictEqual(await listRings(writer), [location(102)]);
    if (events.supported) deepStrictEqual((await events.list()).events, []);
    console.log(`${JSON.stringify(mode)}: signed in with OAuth, each token read only its own agent's ring`);
  }

  await second.subscription.cancel();
  await first.subscription.cancel();
  say(mention(103, RESEARCHER));
  await deadline(reactions.wait("103 warning"), 60_000, "the warning for Researcher");
  deepStrictEqual(received.length, 2);
  console.log("after unsubscribing, the next mention was flagged and nothing was sent");
  await Promise.all([first.client.close(), second.client.close()]);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  dev.kill("SIGINT");
  await dev.exited;
  zulip.stop(true);
  receiver.stop(true);
  await rm(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
