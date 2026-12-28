import { agentTurnsSinceHuman, calledAgents, type Agent, type Config, type Message } from "./rules";
import { ZulipError, type Fetch, type Zulip } from "./zulip";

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

/** Where an agent was called: the webhook body, and what /mcp lists. */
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
const WEBHOOK_RETRY_DELAYS_MS = [5_000, 10_000];
const KEPT_LOCATIONS = 20;

export function createBell({ config, zulip, store, fetch, sleep, now }: BellDeps) {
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

  function remember(agent: Agent, message: Message) {
    const key = `locations:${agent.userId}`;
    store.put(key, [locate(message), ...(store.get<Location[]>(key) ?? [])].slice(0, KEPT_LOCATIONS));
  }

  async function callWebhook({ url, key }: { url: string; key: string }, message: Message) {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(locate(message)),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`webhook answered ${res.status}`);
  }

  async function wake(agent: Agent, message: Message): Promise<boolean> {
    if (agent.wake.kind === "poll") {
      store.put(`rings:${agent.userId}`, (store.get<number>(`rings:${agent.userId}`) ?? 0) + 1);
      console.log(`rang ${agent.name} for ${message.id}`);
      return true;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await callWebhook(agent.wake, message);
        console.log(`rang ${agent.name} for ${message.id}`);
        return true;
      } catch (error) {
        console.error(`ringing ${agent.name} for ${message.id}: ${error}`);
        const delay = WEBHOOK_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) return false;
        await sleep(delay);
      }
    }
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
    if (config.mcp) allowed.forEach((agent, i) => rang[i] && remember(agent, message));
    if (allowed.length < agents.length) await react(message, "octagonal_sign");
    if (rang.includes(true)) await react(message, "bell");
    if (rang.includes(false)) await react(message, "warning");
  }

  return {
    cursor: (): Cursor => ({ queue: store.get("queue"), lastMessageId: store.get("lastMessageId") }),

    /** Rings for `messages`, oldest first, then remembers `queue`. The first call ever only sets the starting point. */
    async heard(messages: Message[], queue: Queue) {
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
  };
}
