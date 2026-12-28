import { createEvents, EVENT, Refused } from "./events";
import { agentTurnsSinceHuman, calledAgents, type Agent, type Config, type Message } from "./rules";
import { request, ZulipError, type Fetch, type Zulip } from "./zulip";

export interface Store {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}

export interface Queue {
  id: string;
  lastEventId: number;
  timeoutMs: number;
}

export interface Cursor {
  queue: Queue | undefined;
  lastMessageId: number | undefined;
}

/** Where an agent was called: the webhook body, an MCP event's data, and what /mcp lists. */
export interface Location {
  channel: Message["display_recipient"];
  topic: string;
  message_id: number;
  sender_id: number;
  sender_is_human: boolean;
}

export interface BellDeps {
  config: Config;
  zulip: Zulip;
  store: Store;
  fetch: Fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const HOUR_MS = 3_600_000;
const RETRY_DELAYS_MS = [5_000, 10_000];
const KEPT_LOCATIONS = 20;

export function createBell({ config, zulip, store, fetch, sleep, now }: BellDeps) {
  const events = createEvents({ config, store, fetch, now });
  const react = (message: Message, emoji_name: string) =>
    zulip("POST", `/messages/${message.id}/reactions`, { emoji_name }).catch((error) => console.error(String(error)));

  /** Counts this wake against the agent's hour, unless the hour is used up. */
  function takeWake(agent: Agent): boolean {
    const key = `wakes:${agent.userId}`;
    const hour = Math.floor(now() / HOUR_MS);
    const used = store.get<{ hour: number; count: number }>(key);
    const count = used?.hour === hour ? used.count : 0;
    if (count >= config.maxWakesPerHour) return false;
    store.put(key, { hour, count: count + 1 });
    return true;
  }

  const locate = (message: Message): Location => ({
    channel: message.display_recipient,
    topic: message.subject,
    message_id: message.id,
    sender_id: message.sender_id,
    sender_is_human: config.humans.includes(message.sender_id),
  });

  /** A message rung again, as after a crash, replaces its earlier entry. */
  function remember(agent: Agent, message: Message) {
    const key = `locations:${agent.userId}`;
    const earlier = (store.get<Location[]>(key) ?? []).filter((l) => l.message_id !== message.id);
    store.put(key, [locate(message), ...earlier].slice(0, KEPT_LOCATIONS));
  }

  async function callWebhook({ url, key }: { url: string; key: string }, message: Message) {
    const init = {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(locate(message)),
    };
    const res = await request(fetch, url, init, 30_000, (res) => res);
    if (!res.ok) throw new Error(`webhook answered ${res.status}`);
  }

  async function retry(ring: string, send: () => Promise<void>): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        await send();
        console.log(`rang ${ring}`);
        return true;
      } catch (error) {
        console.error(`ringing ${ring}: ${error}`);
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined || error instanceof Refused) return false;
        await sleep(delay);
      }
    }
  }

  /** Sends the same event ID on every attempt and after a crash, so a receiver can drop repeats. */
  async function sendEvent(agent: Agent, message: Message, ring: string): Promise<boolean> {
    if (!config.mcp) {
      console.error(`ringing ${ring}: mcp is not configured`);
      return false;
    }
    // Before the event, because the agent may call list_rings as soon as it arrives.
    remember(agent, message);
    const subscriptions = (await events.live()).filter((s) => s.agent === agent.userId);
    if (subscriptions.length === 0) {
      console.error(`ringing ${ring}: no subscription`);
      return false;
    }
    const eventId = `mention_${message.id}_${agent.userId}`;
    const timestamp = new Date(message.timestamp * 1000).toISOString();
    const body = JSON.stringify({ eventId, name: EVENT.name, timestamp, data: locate(message), cursor: null });
    // Each attempt reads the subscription again: it may have ended or been renewed with another secret since.
    const attempt = (id: string) => async () => {
      const s = (await events.live()).find((s) => s.id === id);
      if (!s) throw new Refused(`${id} has ended`);
      await events.deliver(s, eventId, body);
    };
    const sent = await Promise.all(subscriptions.map(({ id }) => retry(`${ring} through ${id}`, attempt(id))));
    return sent.includes(true);
  }

  async function wake(agent: Agent, message: Message): Promise<boolean> {
    const { wake } = agent;
    const ring = `${agent.name} for ${message.id}`;
    if (wake.kind === "poll") {
      store.put(`rings:${agent.userId}`, (store.get<number>(`rings:${agent.userId}`) ?? 0) + 1);
      console.log(`rang ${ring}`);
      return true;
    }
    if (wake.kind === "mcp") return sendEvent(agent, message, ring);
    return retry(ring, () => callWebhook(wake, message));
  }

  async function answer(message: Message) {
    const agents = calledAgents(message, config);
    if (agents.length === 0) return;
    const { messages } = await zulip("GET", "/messages", {
      anchor: String(message.id),
      num_before: 100,
      num_after: 0,
      narrow: [
        { operator: "channel", operand: message.stream_id },
        { operator: "topic", operand: message.subject },
      ],
    });
    const allowed = agentTurnsSinceHuman(messages, config) >= config.maxAgentTurns ? [] : agents.filter(takeWake);
    const rang = await Promise.all(allowed.map((agent) => wake(agent, message)));
    if (config.mcp) allowed.forEach((agent, i) => rang[i] && agent.wake.kind !== "mcp" && remember(agent, message));
    if (allowed.length < agents.length) await react(message, "octagonal_sign");
    if (rang.includes(true)) await react(message, "bell");
    if (rang.includes(false)) await react(message, "warning");
  }

  return {
    cursor: (): Cursor => ({ queue: store.get("queue"), lastMessageId: store.get("lastMessageId") }),

    /** Rings for `messages`, oldest first, then remembers `queue`. The first call ever only sets the starting point. */
    async heard(messages: Message[], queue: Queue) {
      // Clears what a new config ended, so that undoing the change later does not bring it back.
      await events.live();
      if (store.get("lastMessageId") === undefined) store.put("lastMessageId", messages.at(-1)?.id ?? 0);
      for (const message of messages) {
        if (message.id <= store.get<number>("lastMessageId")!) continue;
        try {
          await answer(message);
        } catch (error) {
          // Zulip will refuse this message every time, so waiting on it would silence everyone.
          if (!(error instanceof ZulipError) || error.status !== 400) throw error;
          console.error(`skipped ${message.id}: ${error}`);
          await react(message, "warning");
        }
        store.put("lastMessageId", message.id);
      }
      store.put("queue", queue);
    },

    /** Only grows; a polling agent looks for a change. */
    rings: (userId: number) => store.get<number>(`rings:${userId}`) ?? 0,

    /** Newest first. */
    locations: (userId: number) => store.get<Location[]>(`locations:${userId}`) ?? [],

    subscribe: events.subscribe,
    unsubscribe: events.unsubscribe,
  };
}
