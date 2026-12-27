import { DurableObject } from "cloudflare:workers";
import { createBell, type Queue, type Store } from "./bell";
import { listen } from "./listener";
import type { Config, Message } from "./rules";
import { createZulip } from "./zulip";

interface Env {
  DOORBELL: DurableObjectNamespace<Doorbell>;
  CONFIG: string;
  ZULIP_BOT_KEY: string;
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
}

async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  return crypto.subtle.timingSafeEqual(x!, y!);
}

export default {
  // The token sits in the URL because a Muse hook script may not hold credentials.
  // The answer is a bare counter: it shows when an agent was called and nothing else.
  async fetch(request, env) {
    const token = new URL(request.url).pathname.match(/^\/rings\/([^/]+)$/)?.[1];
    if (request.method === "GET" && token) {
      for (const { userId, wake } of connections(env).config.agents) {
        if (wake.kind === "poll" && (await sameSecret(token, wake.token))) {
          return Response.json({ rings: await env.DOORBELL.getByName("main").rings(userId) });
        }
      }
    }
    return new Response("not found", { status: 404 });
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
