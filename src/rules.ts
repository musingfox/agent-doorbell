export interface Message {
  id: number;
  type: "stream" | "private";
  sender_id: number;
  content: string;
  subject: string;
  stream_id: number;
  /** The channel's name when `type` is "stream". */
  display_recipient: string | object[];
  /** Unix seconds. */
  timestamp: number;
}

export interface Agent {
  name: string;
  userId: number;
  /** `mcp` sends an event to the callbacks the agent's MCP client subscribed; it needs `Config.mcp`. */
  wake: { kind: "webhook"; url: string; key: string } | { kind: "poll"; token: string } | { kind: "mcp" };
}

/** The bot at `botEmail` hears every channel it is subscribed to. Keep it out of `agents`. */
export interface Config {
  site: string;
  botEmail: string;
  humans: number[];
  agents: Agent[];
  /** Agent messages in one topic without a human one. Only the last 101 messages are counted, so a higher limit is never reached. */
  maxAgentTurns: number;
  /** Per agent and clock hour, across topics, because agents can escape `maxAgentTurns` by opening new ones. */
  maxWakesPerHour: number;
  /**
   * Opens /mcp, where the owner lets one MCP client per sign-in read one agent's ring locations, and subscribe to them if the agent's wake is `mcp`.
   * Changing the passphrase ends every sign-in and subscription. `callbackHosts` are the hosts event callbacks may go to, by default only
   * `connectors.api.openai.com`; a loopback host in it works only while the doorbell runs on loopback too, as in `cf dev`.
   */
  mcp?: { ownerPassphrase: string; callbackHosts?: string[] };
}

const RESOLVED_TOPIC_PREFIX = "✔ ";

export function mentionedUserIds(html: string): number[] {
  const ids = new Set<number>();
  for (const [tag] of html.matchAll(/<span\b[^>]*>/g)) {
    const classes = tag.match(/\bclass="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];
    const id = tag.match(/\bdata-user-id="(\d+)"/)?.[1];
    if (id && classes.includes("user-mention") && !classes.includes("silent")) ids.add(Number(id));
  }
  return [...ids];
}

/** Agents `message` asks for, before looking at the topic's history. */
export function calledAgents(message: Message, config: Config): Agent[] {
  const known = config.humans.includes(message.sender_id) || config.agents.some((a) => a.userId === message.sender_id);
  if (message.type !== "stream" || !known || message.subject.startsWith(RESOLVED_TOPIC_PREFIX)) return [];
  const mentioned = mentionedUserIds(message.content);
  return config.agents.filter((a) => a.userId !== message.sender_id && mentioned.includes(a.userId));
}

/** `history` is the topic up to and including the message being judged, oldest first. */
export function agentTurnsSinceHuman(history: Message[], config: Config): number {
  let turns = 0;
  for (const m of history.toReversed()) {
    if (config.humans.includes(m.sender_id)) break;
    if (config.agents.some((a) => a.userId === m.sender_id)) turns++;
  }
  return turns;
}
