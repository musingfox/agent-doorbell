import type { Store } from "./bell";
import type { Config } from "./rules";
import { request, type Fetch } from "./zulip";

/** The one event an MCP client can subscribe to. `data` is the webhook body: where, never what. */
export const EVENT = {
  name: "mention.created",
  description: "Your agent was mentioned in Zulip. The data says where, never what: read the message in Zulip. If the data is missing, call list_rings.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: {
      channel: { type: "string" },
      topic: { type: "string" },
      message_id: { type: "integer" },
      sender_id: { type: "integer" },
      sender_is_human: { type: "boolean" },
    },
    required: ["channel", "topic", "message_id", "sender_id", "sender_is_human"],
    additionalProperties: false,
  },
};

/** A JSON-RPC result or error, for /mcp to send as it is. */
export type Answer = { result: Record<string, unknown> } | { error: { code: number; message: string; data?: Record<string, unknown> } };

export interface Subscription {
  id: string;
  agent: number;
  /** The passphrase fingerprint it was granted under. */
  owner: string;
  url: string;
  secret: string;
  /** The secret a renewal replaced, which still signs until `until`. */
  previous?: { secret: string; until: number };
  expires: number;
  verifiedUntil: number;
}

export interface EventsDeps {
  config: Config;
  store: Store;
  fetch: Fetch;
  now: () => number;
}

/** Another attempt would not help: the callback answered 410 or 413, or the subscription has ended. */
export class Refused extends Error {}

export const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
export const FORBIDDEN = -32024;
// OpenAI's page has this code; the draft has since renumbered it -32027.
const CALLBACK_ENDPOINT_ERROR = -32015;
// Reported by users as ChatGPT's callback host; OpenAI does not document it.
const DEFAULT_CALLBACK_HOSTS = ["connectors.api.openai.com"];
const MAX_SUBSCRIPTIONS = 3;
const MAX_TTL_MS = 86_400_000;
const VERIFIED_MS = 86_400_000;
const ROTATION_MS = 3_600_000;
const TIMEOUT_MS = 10_000;

const timedOut = (error: unknown) => error instanceof Error && error.name === "TimeoutError";
const refuse = (code: number, message: string, data?: Record<string, unknown>): Answer => ({ error: { code, message, data } });
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function fingerprint(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function sameText(a: string, b: string): Promise<boolean> {
  const [x, y] = (await Promise.all([fingerprint(a), fingerprint(b)])).map((h) => new TextEncoder().encode(h));
  return x!.reduce((diff, byte, i) => diff | (byte ^ y![i]!), 0) === 0;
}

/** The key of a Standard Webhooks secret: `whsec_` and base64 of 24 to 64 bytes. */
function signingKey(secret: unknown): Uint8Array | undefined {
  const encoded = typeof secret === "string" ? secret.match(/^whsec_([A-Za-z0-9+/]+={0,2})$/)?.[1] : undefined;
  if (encoded === undefined) return;
  try {
    const key = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    return key.length >= 24 && key.length <= 64 ? key : undefined;
  } catch {
    return;
  }
}

/** One space-separated Standard Webhooks signature per secret. */
async function sign(secrets: string[], webhookId: string, timestamp: number, body: string): Promise<string> {
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const key = await crypto.subtle.importKey("raw", signingKey(secret)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
      return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
    }),
  );
  return signatures.join(" ");
}

/**
 * MCP event subscriptions, kept under one storage key, and what is sent to their callbacks.
 * Nothing here logs or answers with a secret, a callback URL or what a callback said.
 */
export function createEvents({ config, store, fetch, now }: EventsDeps) {
  const hosts = (config.mcp?.callbackHosts ?? DEFAULT_CALLBACK_HOSTS).map((host) => host.toLowerCase());
  const owner = config.mcp && fingerprint(config.mcp.ownerPassphrase);

  /** `loopback` says whether the server itself runs there, as `cf dev` does. */
  function allowed(url: unknown, loopback: boolean): url is string {
    if (typeof url !== "string") return false;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    const local = LOOPBACK.test(u.hostname);
    const secure = u.protocol === "https:" || (local && u.protocol === "http:");
    return secure && (!local || loopback) && (local || u.port === "") && hosts.includes(u.hostname) && !u.username && !u.password && !u.hash;
  }

  /**
   * The subscriptions that may still be sent to. The others are cleared: expired, granted under another passphrase, or for an agent or host the config no longer has.
   * Synchronous, so that a caller can read and write without another request in between.
   */
  function stored(current: string | undefined): Subscription[] {
    const all = store.get<Subscription[]>("subscriptions") ?? [];
    const kept = all.filter(
      (s) =>
        s.owner === current &&
        s.expires > now() &&
        hosts.includes(new URL(s.url).hostname) &&
        config.agents.some((a) => a.userId === s.agent && a.wake.kind === "mcp"),
    );
    if (kept.length < all.length) store.put("subscriptions", kept);
    return kept;
  }

  const live = async () => stored(await owner);

  /**
   * Signs afresh on every attempt; the old secret signs too while a rotation lasts. `read` runs within the same timeout.
   * A failed request throws only a category, never the URL.
   */
  async function post<T>(s: Pick<Subscription, "id" | "url" | "secret" | "previous">, webhookId: string, body: string, read: (res: Response) => T | Promise<T>): Promise<T> {
    const timestamp = Math.floor(now() / 1000);
    const secrets = s.previous && s.previous.until > now() ? [s.secret, s.previous.secret] : [s.secret];
    const headers = {
      "content-type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await sign(secrets, webhookId, timestamp, body),
      "x-mcp-subscription-id": s.id,
    };
    const send: Fetch = async (url, init) => {
      try {
        return await fetch(url, init);
      } catch (error) {
        throw new Error(timedOut(error) ? "timeout" : "connection_refused");
      }
    };
    return request(send, s.url, { method: "POST", headers, body, redirect: "manual" }, TIMEOUT_MS, read);
  }

  /** Why the callback did not prove that it asked for these events, or undefined if it did. */
  async function challenge(s: Pick<Subscription, "id" | "url" | "secret">): Promise<string | undefined> {
    const challenge = crypto.randomUUID();
    try {
      return await post(s, `msg_verification_${crypto.randomUUID()}`, JSON.stringify({ type: "verification", challenge }), async (res) => {
        if (res.status >= 500) return "http_5xx";
        if (res.status >= 400) return "http_4xx";
        let echoed: unknown;
        try {
          if (res.ok) echoed = ((await res.json()) as any)?.challenge;
        } catch (error) {
          if (timedOut(error)) return "timeout";
        }
        return typeof echoed === "string" && (await sameText(echoed, challenge)) ? undefined : "challenge_failed";
      });
    } catch (error) {
      return (error as Error).message;
    }
  }

  const subscriptionId = async (agent: number, url: string) => `sub_${(await fingerprint(JSON.stringify([agent, url, EVENT.name, {}]))).slice(0, 32)}`;

  return {
    live,

    /** Sends one event to `s`. A failure throws, as `Refused` when another attempt would not help. */
    async deliver(s: Subscription, eventId: string, body: string) {
      const res = await post(s, eventId, body, (res) => res);
      if (res.ok) return;
      const error = `${s.id} answered ${res.status}`;
      throw res.status === 410 || res.status === 413 ? new Refused(error) : new Error(error);
    },

    /** Creates or renews `agent`'s subscription. The caller has checked that the agent is woken by events. */
    async subscribe(agent: number, params: any, loopback: boolean): Promise<Answer> {
      if (params?.name !== EVENT.name) return refuse(-32023, "No such event", { kind: "event" });
      const args = params.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args) || Object.keys(args).length > 0) return refuse(-32602, "mention.created takes no arguments.");
      const { mode, url, secret } = params.delivery ?? {};
      if (mode !== "webhook") return refuse(-32026, "Only webhook delivery is supported.", { feature: "deliveryMode", value: mode ?? null });
      if (!allowed(url, loopback)) return refuse(-32602, "The callback must be https on an allowed host.");
      if (!signingKey(secret)) return refuse(-32602, "The secret must be whsec_ and base64 of 24 to 64 bytes.");
      const { ttlMs } = params;
      if (ttlMs !== undefined && ttlMs !== null && !(typeof ttlMs === "number" && ttlMs > 0)) return refuse(-32602, "ttlMs must be positive or null.");

      // One callback written two ways, such as with its default port, is one subscription.
      const href = new URL(url).href;
      const id = await subscriptionId(agent, href);
      const current = (await owner)!;
      const full = (subs: Subscription[]) => subs.filter((s) => s.agent === agent && s.id !== id).length >= MAX_SUBSCRIPTIONS;
      const exhausted = refuse(-32025, "Too many subscriptions for this agent.", { limit: "subscriptions", max: MAX_SUBSCRIPTIONS });
      const before = stored(current);
      if (full(before)) return exhausted;
      let verifiedUntil = before.find((s) => s.id === id)?.verifiedUntil ?? 0;
      if (verifiedUntil <= now()) {
        const reason = await challenge({ id, url: href, secret });
        if (reason) return refuse(CALLBACK_ENDPOINT_ERROR, "CallbackEndpointError", { reason });
        verifiedUntil = now() + VERIFIED_MS;
      }
      // Nothing awaits from here on, so the record builds on what is stored now, which another request may have changed.
      const subs = stored(current);
      if (full(subs)) return exhausted;
      const existing = subs.find((s) => s.id === id);
      // `ttlMs: null` asks for no end, but every grant here ends.
      const expires = now() + Math.min(ttlMs ?? MAX_TTL_MS, MAX_TTL_MS);
      const rotating = existing?.previous && existing.previous.until > now() ? existing.previous : undefined;
      const previous = existing && existing.secret !== secret ? { secret: existing.secret, until: now() + ROTATION_MS } : rotating;
      store.put("subscriptions", [...subs.filter((s) => s.id !== id), { id, agent, owner: current, url: href, secret, previous, expires, verifiedUntil }]);
      return { result: { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false } };
    },

    /** Idempotent: removing what is not there succeeds too. */
    async unsubscribe(agent: number, params: any): Promise<Answer> {
      if (params?.name !== EVENT.name) return refuse(-32023, "No such event", { kind: "event" });
      const { url } = params.delivery ?? {};
      if (typeof url !== "string") return refuse(-32602, "delivery.url is required.");
      let href = url;
      try {
        href = new URL(url).href;
      } catch {}
      const id = await subscriptionId(agent, href);
      const subs = stored(await owner);
      if (subs.some((s) => s.id === id)) store.put("subscriptions", subs.filter((s) => s.id !== id));
      return { result: {} };
    },
  };
}
