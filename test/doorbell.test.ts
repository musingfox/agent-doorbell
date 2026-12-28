import { expect, test } from "bun:test";
import { createBell } from "../src/bell";
import { listen } from "../src/listener";
import { mentionedUserIds, type Config, type Message } from "../src/rules";
import { createZulip } from "../src/zulip";

const HUMAN = 1, GROK = 2, MUSE = 3, OTHER = 4, STRANGER = 9;
const GROK_HOOK = "https://grok.test/hook", OTHER_HOOK = "https://other.test/hook";
const POLL_MS = 50_000;
const config: Config = {
  site: "https://zulip.test", botEmail: "bell@zulip.test", humans: [HUMAN], maxAgentTurns: 6, maxWakesPerHour: 20,
  agents: [
    { name: "Grok", userId: GROK, wake: { kind: "webhook", url: GROK_HOOK, key: "grok-key" } },
    { name: "Muse", userId: MUSE, wake: { kind: "poll", token: "muse-token" } },
    { name: "Other", userId: OTHER, wake: { kind: "webhook", url: OTHER_HOOK, key: "other-key" } },
  ],
};
const at = (id: number, silent = false) => `<span class="user-mention${silent ? " silent" : ""}" data-user-id="${id}">@x</span>`;

function harness(settings: Config = config) {
  const state = new Map<string, any>();
  const store = { get: <T>(k: string) => state.get(k) as T | undefined, put: (k: string, v: unknown) => void state.set(k, v) };
  const history: Message[] = [];
  const hooks: { url: string; auth: string; body: any }[] = [], reactions: string[] = [], sleeps: number[] = [];
  let clock = 0, queue = 1, eventId = 0, pruned = -1, events: any[] = [], hookFailures = 0, badTopic = "", zulipDown = 0;
  const fail = (status: number, code: string) => Response.json({ result: "error", code }, { status });
  const fetch = async (url: string, init: RequestInit) => {
    const u = new URL(url), ok = (body: object) => Response.json({ result: "success", ...body });
    if (url === GROK_HOOK || url === OTHER_HOOK) {
      if (hookFailures-- > 0) return new Response("busy", { status: 409 });
      hooks.push({ url, auth: (init.headers as any).authorization, body: JSON.parse(init.body as string) });
      return new Response("{}");
    }
    if (zulipDown-- > 0) return fail(502, "");
    if (u.pathname.endsWith("/register")) return ok({ queue_id: `q${queue}`, last_event_id: eventId });
    if (u.pathname.endsWith("/events")) {
      if (u.searchParams.get("queue_id") !== `q${queue}`) return fail(400, "BAD_EVENT_QUEUE_ID");
      const last = Number(u.searchParams.get("last_event_id"));
      if (last < pruned) return fail(400, "BAD_REQUEST");
      pruned = last;
      events = events.filter((e) => e.id > last);
      if (events.length) return ok({ events });
      clock += POLL_MS;
      return ok({ events: [{ id: ++eventId, type: "heartbeat" }] });
    }
    if (u.pathname.endsWith("/reactions")) {
      reactions.push((init.body as URLSearchParams).get("emoji_name")!);
      return ok({});
    }
    const anchor = u.searchParams.get("anchor")!;
    if (anchor === "newest") return ok({ messages: history.slice(-1) });
    const topic = JSON.parse(u.searchParams.get("narrow") ?? "[]").find((n: any) => n.operator === "topic")?.operand;
    if (topic && topic === badTopic) return fail(400, "BAD_NARROW");
    const newer = u.searchParams.get("num_after") !== "0";
    return ok({ messages: history.filter((m) => (!topic || m.subject === topic) && (newer ? m.id > Number(anchor) : m.id <= Number(anchor))) });
  };
  const zulip = createZulip({ site: settings.site, email: settings.botEmail, key: "zk", fetch });
  const sleep = async (ms: number) => { sleeps.push(ms); clock += ms; };
  const now = () => clock;
  const bell = createBell({ config: settings, zulip, store, fetch, sleep, now });
  return {
    hooks, reactions, sleeps, rings: bell.rings, locations: bell.locations,
    /** A listener that ends on the first quiet poll, with room for a few retries before it. */
    run: () => listen({ zulip, sleep, now, bell: { cursor: async () => bell.cursor(), heard: bell.heard } }, clock + POLL_MS),
    advance: (ms: number) => (clock += ms),
    failHook: (times: number) => (hookFailures = times),
    failZulip: (times: number) => (zulipDown = times),
    refuseTopic: (topic: string) => (badTopic = topic),
    dropQueue: () => { queue++; events = []; pruned = -1; },
    ackElsewhere: () => { pruned = ++eventId; events = []; },
    post(sender_id: number, content: string, over: Partial<Message> = {}) {
      const m: Message = { id: 100 + history.length, type: "stream", sender_id, content, subject: "t", stream_id: 5, display_recipient: "team", ...over };
      history.push(m);
      events.push({ id: ++eventId, type: "message", message: m });
      return m;
    },
  };
}
async function connected(settings: Config = config) {
  const h = harness(settings);
  h.post(HUMAN, at(GROK) + " before the doorbell existed");
  h.dropQueue();
  await h.run();
  expect(h.hooks).toEqual([]);
  return h;
}

test("reads real mentions only", () => {
  expect(mentionedUserIds(at(2) + at(3, true) + '<span class="user-mention" data-user-id="*">@all</span>')).toEqual([2]);
});

test("a mention calls the webhook with a location and a verified sender, in any channel", async () => {
  const h = await connected();
  const m = h.post(HUMAN, at(GROK) + "secret plan", { display_recipient: "marketing" });
  await h.run();
  await h.run();
  expect(h.hooks).toEqual([{ url: GROK_HOOK, auth: "Bearer grok-key", body: { channel: "marketing", topic: "t", message_id: m.id, sender_id: HUMAN, sender_is_human: true } }]);
  expect(h.reactions).toEqual(["bell"]);
});

test("each webhook gets its own key only", async () => {
  const h = await connected();
  h.post(GROK, at(OTHER));
  await h.run();
  expect(h.hooks.map((x) => [x.url, x.auth, x.body.sender_is_human])).toEqual([[OTHER_HOOK, "Bearer other-key", false]]);
});

test("one message can call several agents, each with its own key", async () => {
  const h = await connected();
  h.post(HUMAN, at(GROK) + at(OTHER));
  await h.run();
  expect(h.hooks.map((x) => [x.url, x.auth]).sort()).toEqual([[GROK_HOOK, "Bearer grok-key"], [OTHER_HOOK, "Bearer other-key"]]);
  expect(h.reactions).toEqual(["bell"]);
});

test("a polling agent sees its own counter change", async () => {
  const h = await connected();
  h.post(GROK, at(MUSE));
  await h.run();
  expect([h.rings(MUSE), h.rings(GROK)]).toEqual([1, 0]);
});

test("strangers, self mentions, resolved topics and direct messages ring nobody", async () => {
  const h = await connected();
  h.post(STRANGER, at(GROK));
  h.post(GROK, at(GROK));
  h.post(HUMAN, at(GROK), { subject: "✔ t" });
  h.post(HUMAN, at(GROK), { type: "private" });
  await h.run();
  expect([h.hooks, h.reactions]).toEqual([[], []]);
});

test("the sixth agent message in a row is flagged and rings nobody; a human restarts it", async () => {
  const h = await connected();
  for (let i = 0; i < 3; i++) { h.post(GROK, at(MUSE)); h.post(MUSE, at(GROK)); }
  await h.run();
  expect([h.hooks.length, h.rings(MUSE)]).toEqual([2, 3]);
  expect(h.reactions.filter((r) => r === "octagonal_sign").length).toBe(1);
  h.post(HUMAN, "go on");
  h.post(MUSE, at(GROK));
  await h.run();
  expect(h.hooks.length).toBe(3);
});

test("opening new topics does not escape the hourly limit", async () => {
  const h = await connected();
  for (let i = 0; i < 30; i++) h.post(MUSE, at(GROK), { subject: `new ${i}` });
  await h.run();
  expect(h.hooks.length).toBe(20);
  expect(h.reactions.filter((r) => r === "octagonal_sign").length).toBe(10);
  h.advance(3_600_000);
  h.post(HUMAN, at(GROK));
  await h.run();
  expect(h.hooks.length).toBe(21);
});

test("a refused webhook is retried, then flagged in Zulip", async () => {
  const h = await connected();
  h.failHook(1);
  h.post(HUMAN, at(GROK));
  await h.run();
  expect([h.hooks.length, h.sleeps, h.reactions]).toEqual([1, [5000], ["bell"]]);
  h.failHook(3);
  h.post(HUMAN, at(GROK));
  await h.run();
  expect([h.hooks.length, h.reactions]).toEqual([1, ["bell", "warning"]]);
});

test("a message Zulip refuses to look up does not block the next one", async () => {
  const h = await connected();
  h.refuseTopic("broken");
  h.post(HUMAN, at(GROK), { subject: "broken" });
  h.post(HUMAN, at(GROK));
  await h.run();
  expect([h.hooks.length, h.reactions]).toEqual([1, ["warning", "bell"]]);
});

test("messages sent while no queue existed are caught up once", async () => {
  const h = await connected();
  h.post(HUMAN, at(GROK));
  h.dropQueue();
  await h.run();
  expect(h.hooks.length).toBe(1);
  await h.run();
  expect(h.hooks.length).toBe(1);
});

test("a cursor behind Zulip's acknowledged events recovers without losing the message", async () => {
  const h = await connected();
  h.post(HUMAN, at(GROK));
  h.ackElsewhere();
  await h.run();
  expect(h.hooks.length).toBe(1);
});

test("a Zulip outage is waited out within the same run", async () => {
  const h = await connected();
  h.post(HUMAN, at(GROK));
  h.failZulip(1);
  await h.run();
  expect(h.hooks.length).toBe(1);
});

test("with mcp configured, each delivered ring keeps its location for that agent, newest first, at most 20", async () => {
  const h = await connected({ ...config, maxWakesPerHour: 30, mcp: { ownerPassphrase: "made-up passphrase" } });
  for (let i = 0; i < 21; i++) h.post(HUMAN, at(GROK) + "secret plan", { subject: `t${i}` });
  h.post(HUMAN, at(MUSE), { display_recipient: "marketing" });
  await h.run();
  h.failHook(3);
  h.post(HUMAN, at(GROK), { subject: "undelivered" });
  await h.run();
  expect(h.locations(GROK)).toEqual(h.hooks.map((x) => x.body).reverse().slice(0, 20));
  expect(h.locations(MUSE)).toEqual([{ channel: "marketing", topic: "t", message_id: 122, sender_id: HUMAN, sender_is_human: true }]);
});

test("without mcp configured, no location is kept", async () => {
  const h = await connected();
  h.post(HUMAN, at(GROK) + at(MUSE));
  await h.run();
  expect([h.locations(GROK), h.locations(MUSE)]).toEqual([[], []]);
});
