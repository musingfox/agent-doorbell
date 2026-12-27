import { DurableObject } from "cloudflare:workers";
import { createBell, type Queue, type Store } from "./bell";
import { listen } from "./listener";
import { createPassphraseGuard, serveOAuth } from "./oauth";
import type { Config, Message } from "./rules";
import { createZulip } from "./zulip";

interface Env {
  DOORBELL: DurableObjectNamespace<Doorbell>;
  CONFIG: string;
  ZULIP_BOT_KEY: string;
  OAUTH_KV: KVNamespace;
}

// Just under the cron interval in cloudflare.config.ts.
const LISTEN_MS = 295_000;

const sleep = (ms: number) => scheduler.wait(ms);

function connections(env: Env) {
  const config: Config = JSON.parse(env.CONFIG);
  const zulip = createZulip({
    site: config.site,
    email: config.botEmail,
    key: env.ZULIP_BOT_KEY,
    fetch: (url, init) => fetch(url, init),
  });
  return { config, zulip };
}

/** Holds what must survive between listeners. It never waits on Zulip's long poll, because its waiting is billed. */
export class Doorbell extends DurableObject<Env> {
  private bell = createBell({
    ...connections(this.env),
    store: this.ctx.storage.kv as Store,
    fetch: (url, init) => fetch(url, init),
    sleep,
    now: Date.now,
  });
  private guard = createPassphraseGuard(this.ctx.storage.kv as Store, Date.now);
  private turn: Promise<void> = Promise.resolve();

  cursor() {
    return this.bell.cursor();
  }

  // One batch at a time: two listeners may overlap, and both would ring for the same message.
  heard(messages: Message[], queue: Queue): Promise<void> {
    const result = this.turn.then(() => this.bell.heard(messages, queue));
    this.turn = result.catch(() => {});
    return result;
  }

  rings(userId: number) {
    return this.bell.rings(userId);
  }

  locations(userId: number) {
    return this.bell.locations(userId);
  }

  passphrase(source: string, correct: boolean) {
    return this.guard(source, correct);
  }

  subscribe(agent: number, params: unknown, loopback: boolean) {
    return this.bell.subscribe(agent, params, loopback);
  }

  unsubscribe(agent: number, params: unknown) {
    return this.bell.unsubscribe(agent, params);
  }
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  return crypto.subtle.timingSafeEqual(x!, y!);
}

export default {
  // The token sits in the URL because a Muse hook script may not hold credentials.
  // The answer is a bare counter: it shows when an agent was called and nothing else.
  async fetch(request, env, ctx) {
    const { config } = connections(env);
    const bell = env.DOORBELL.getByName("main");
    const token = new URL(request.url).pathname.match(/^\/rings\/([^/]+)$/)?.[1];
    if (request.method === "GET" && token) {
      for (const { userId, wake } of config.agents) {
        if (wake.kind === "poll" && (await sameSecret(token, wake.token))) {
          return Response.json({ rings: await bell.rings(userId) });
        }
      }
    }
    return serveOAuth(request, {
      config,
      kv: env.OAUTH_KV,
      ctx,
      sameSecret,
      locations: (userId) => bell.locations(userId),
      passphrase: (source, correct) => bell.passphrase(source, correct),
      subscribe: (agent, params, loopback) => bell.subscribe(agent, params, loopback),
      unsubscribe: (agent, params) => bell.unsubscribe(agent, params),
    });
  },

  async scheduled(controller, env) {
    const bell = env.DOORBELL.getByName("main");
    await listen(
      {
        zulip: connections(env).zulip,
        bell: { cursor: () => bell.cursor(), heard: (messages, queue) => bell.heard(messages, queue) },
        sleep,
        now: Date.now,
      },
      controller.scheduledTime + LISTEN_MS,
    );
  },
} satisfies ExportedHandler<Env>;
