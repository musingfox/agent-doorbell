// Against the local dev server: a fake Zulip mentions an agent, the cron run rings it, and the official
// MCP client signs in through the consent page and reads that ring. Run it with `bun test/e2e.ts`.
// Everything is made up and lives in a temporary directory that is removed at the end.
import { deepStrictEqual } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider, type VersionNegotiationMode } from "@modelcontextprotocol/client";

const HUMAN = 1001, RESEARCHER = 2001, WRITER = 2002;
const PASSPHRASE = "made-up e2e passphrase";
const CALLBACK = "http://127.0.0.1:1/callback";
const message = {
  id: 101, type: "stream", sender_id: HUMAN, subject: "made-up topic", stream_id: 5, display_recipient: "made-up-channel",
  content: `<span class="user-mention" data-user-id="${RESEARCHER}">@Researcher</span> made-up question`,
};

function deadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms))]);
}

let rung: () => void;
const bellReaction = new Promise<void>((resolve) => (rung = resolve));
let heard = false;
const zulip = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url), ok = (body: object) => Response.json({ result: "success", ...body });
    if (url.pathname.endsWith("/register")) return ok({ queue_id: "made-up-queue", last_event_id: 0, event_queue_longpoll_timeout_seconds: 2 });
    if (url.pathname.endsWith("/events")) {
      if (!heard) return (heard = true), ok({ events: [{ id: 1, type: "message", message }] });
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return ok({ events: [{ id: 2, type: "heartbeat" }] });
    }
    if (url.pathname.endsWith("/reactions")) {
      if ((await request.formData()).get("emoji_name") === "bell") rung();
      return ok({});
    }
    return ok({ messages: url.searchParams.get("anchor") === "newest" ? [] : [message] });
  },
});

const config = {
  site: `http://127.0.0.1:${zulip.port}`, botEmail: "doorbell-bot@example.test", humans: [HUMAN], maxAgentTurns: 6, maxWakesPerHour: 20,
  agents: [
    { name: "Researcher", userId: RESEARCHER, wake: { kind: "poll", token: "made-up-poll-token-researcher" } },
    { name: "Writer", userId: WRITER, wake: { kind: "poll", token: "made-up-poll-token-writer" } },
  ],
  mcp: { ownerPassphrase: PASSPHRASE },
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
async function signIn(agent: number, mode: VersionNegotiationMode): Promise<Client> {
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
  const client = new Client({ name: "made-up-e2e-client", version: "0.0.0" }, { versionNegotiation: { mode } });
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

async function listRings(client: Client) {
  const result: any = await client.callTool({ name: "list_rings", arguments: {} });
  return JSON.parse(result.content[0].text);
}

let failed = false;
try {
  await deadline(started(), 90_000, "the dev server");
  fetch(`${base}/cdn-cgi/local/scheduled`).catch(() => {});
  await deadline(bellReaction, 60_000, "the ring");
  console.log("rang Researcher through the cron handler");

  for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
    const researcher = await signIn(RESEARCHER, mode);
    deepStrictEqual((await researcher.listTools()).tools.map((t) => t.name), ["list_rings"]);
    deepStrictEqual(await listRings(researcher), [
      { channel: "made-up-channel", topic: "made-up topic", message_id: 101, sender_id: HUMAN, sender_is_human: true },
    ]);
    const writer = await signIn(WRITER, mode);
    deepStrictEqual(await listRings(writer), []);
    console.log(`${JSON.stringify(mode)}: signed in with OAuth, Researcher's token read its ring, Writer's read none`);
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  dev.kill("SIGINT");
  await dev.exited;
  zulip.stop(true);
  await rm(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
