import type { Cursor, Queue } from "./bell";
import type { Message } from "./rules";
import { ZulipError, type Zulip } from "./zulip";

export interface ListenerDeps {
  zulip: Zulip;
  bell: {
    cursor(): Promise<Cursor>;
    heard(messages: Message[], queue: Queue): Promise<void>;
  };
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const ERROR_DELAY_MS = 5_000;

/** Long-polls Zulip until `until`. Zulip keeps events it has not seen acknowledged, so the next listener continues here. */
export async function listen({ zulip, bell, sleep, now }: ListenerDeps, until: number) {
  async function connect(lastMessageId: number | undefined): Promise<Queue> {
    const body = await zulip("POST", "/register", { event_types: ["message"], apply_markdown: true });
    const queue: Queue = {
      id: body.queue_id,
      lastEventId: body.last_event_id,
      timeoutMs: (body.event_queue_longpoll_timeout_seconds ?? 90) * 1000,
    };
    const { messages } = await zulip("GET", "/messages", lastMessageId === undefined
      ? { anchor: "newest", num_before: 1, num_after: 0 }
      : { anchor: String(lastMessageId), include_anchor: false, num_before: 0, num_after: 5000 });
    await bell.heard(messages, queue);
    return queue;
  }

  let queue: Queue | undefined;
  let refused = false;
  while (now() < until) {
    try {
      if (!queue) {
        const cursor = await bell.cursor();
        queue = (refused ? undefined : cursor.queue) ?? (await connect(cursor.lastMessageId));
        refused = false;
      }
      const wait = Math.max(1, Math.min(queue.timeoutMs, until - now()));
      const { events } = await zulip("GET", "/events", { queue_id: queue.id, last_event_id: queue.lastEventId }, wait);
      if (events.length === 0) continue;
      const next: Queue = { ...queue, lastEventId: events.at(-1).id };
      await bell.heard(events.filter((e: any) => e.type === "message").map((e: any) => e.message), next);
      queue = next;
    } catch (error) {
      if (now() >= until) return;
      // Expired, or its events were already acknowledged further than our cursor.
      refused = error instanceof ZulipError && error.status === 400;
      if (refused) queue = undefined;
      console.error(String(error));
      await sleep(ERROR_DELAY_MS);
    }
  }
}
