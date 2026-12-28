import { expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createBell } from "../src/bell";
import { listen } from "../src/listener";
import { mentionedUserIds, type Config, type Message } from "../src/rules";
import { createZulip } from "../src/zulip";

const HUMAN = 1, GROK = 2, MUSE = 3, OTHER = 4, DOT = 5, SPARK = 6, STRANGER = 9;
const GROK_HOOK = "https://grok.test/hook", OTHER_HOOK = "https://other.test/hook";
const DOT_CALLBACK = "https://callback.test/dot", SPARK_CALLBACK = "https://callback.test/spark";
const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`, NEW_SECRET = `whsec_${Buffer.alloc(32, 2).toString("base64")}`;
const PASSPHRASE = "made-up passphrase";
const POLL_MS = 50_000;
const DAY_MS = 86_400_000;
const config: Config = {
  site: "https://zulip.test", botEmail: "bell@zulip.test", humans: [HUMAN], maxAgentTurns: 6, maxWakesPerHour: 20,
  agents: [
    { name: "Grok", userId: GROK, wake: { kind: "webhook", url: GROK_HOOK, key: "grok-key" } },
    { name: "Muse", userId: MUSE, wake: { kind: "poll", token: "muse-token" } },
    { name: "Other", userId: OTHER, wake: { kind: "webhook", url: OTHER_HOOK, key: "other-key" } },
  ],
};
const withEvents: Config = {
  ...config,
  agents: [...config.agents, { name: "Dot", userId: DOT, wake: { kind: "mcp" } }, { name: "Spark", userId: SPARK, wake: { kind: "mcp" } }],
  mcp: { ownerPassphrase: PASSPHRASE, callbackHosts: ["callback.test"] },
};
const at = (id: number, silent = false) => `<span class="user-mention${silent ? " silent" : ""}" data-user-id="${id}">@x</span>`;

const logs: string[] = [];
for (const level of ["log", "error"] as const) {
  spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
}

/** Checks a Standard Webhooks signature with Node's own HMAC, not the code under test. */
function signedWith(secret: string, headers: Headers, body: string): boolean {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(`${headers.get("webhook-id")}.${headers.get("webhook-timestamp")}.${body}`).digest("base64");
  return headers.get("webhook-signature")!.split(" ").includes(`v1,${expected}`);
}

/**
 * Stands in for the timers until `restore`, so that a test sees which are pending and fires them without waiting.
 * AbortSignal.timeout is replaced too, with what it does: a timer that nothing can clear.
 */
function fakeTimers() {
  const real = { setTimeout, clearTimeout, timeout: AbortSignal.timeout };
  const pending = new Map<number, { ms: number; fire: () => void }>(), fired: number[] = [];
  let started = 0;
  globalThis.setTimeout = ((fire: () => void, ms: number) => (pending.set(++started, { ms, fire }), started)) as any;
  globalThis.clearTimeout = ((id: number) => void pending.delete(id)) as any;
  AbortSignal.timeout = (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
    return controller.signal;
  };
  return {
    started: () => started,
    pending: () => [...pending.values()].map((t) => t.ms),
    /** The durations of the timers that fired. */
    fired,
    /** Runs `action`, firing each timer that is still pending once everything else has waited. */
    async firing<T>(action: () => Promise<T>): Promise<T> {
      let done = false;
      const result = action().finally(() => (done = true));
      while (!done) {
        await new Promise((resolve) => setImmediate(resolve));
        for (const [id, timer] of pending) {
          pending.delete(id);
          fired.push(timer.ms);
          timer.fire();
        }
      }
      return result;
    },
    restore() {
      Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
      AbortSignal.timeout = real.timeout;
    },
  };
}

/** What fetch does with a server that stops answering, before its headers or during its body: only the request's signal ends the wait. */
function stall(signal: AbortSignal, until: "headers" | "body", onCancel: () => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (until === "headers") return signal.addEventListener("abort", () => reject(signal.reason));
    const body = new ReadableStream({
      start: (body) => signal.addEventListener("abort", () => body.error(signal.reason)),
      cancel: onCancel,
    });
    resolve(new Response(body));
  });
}

function harness(start: Config = config) {
  let settings = start;
  const state = new Map<string, any>();
  const store = { get: <T>(k: string) => state.get(k) as T | undefined, put: (k: string, v: unknown) => void state.set(k, v) };
  const history: Message[] = [];
  const hooks: { url: string; auth: string; body: any }[] = [], reactions: string[] = [], sleeps: number[] = [];
  /** Every POST to an MCP event callback, with what `list_rings` showed for that agent at that moment. */
  const callbacks: { url: string; headers: Headers; body: string; listed: number[] }[] = [];
  let callbackAnswers: (number | "timeout")[] = [], redirectsFollowed = 0, duringSleep: (() => unknown) | undefined;
  let clock = 0, queue = 1, eventId = 0, pruned = -1, events: any[] = [], hookFailures = 0, badTopic = "", zulipDown = 0;
  const hangs = new Map<string, { until: "headers" | "body"; times: number }>();
  let cancelled = 0, failCancel = false;
  const fail = (status: number, code: string) => Response.json({ result: "error", code }, { status });
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url), ok = (body: object) => Response.json({ result: "success", ...body });
    const hang = hangs.get(u.hostname);
    if (hang && hang.times-- > 0) {
      return stall(init.signal!, hang.until, () => {
        cancelled++;
        if (failCancel) throw new Error("made-up cancel failure");
      });
    }
    if (url === GROK_HOOK || url === OTHER_HOOK) {
      if (hookFailures-- > 0) return new Response("busy", { status: 409 });
      hooks.push({ url, auth: (init.headers as any).authorization, body: JSON.parse(init.body as string) });
      return new Response("{}");
    }
    if (u.hostname === "elsewhere.test") {
      redirectsFollowed++;
      return new Response("{}");
    }
    if (u.hostname === "callback.test") {
      const headers = new Headers(init.headers), body = init.body as string, sent = JSON.parse(body);
      if (sent.type === "verification") return Response.json({ challenge: sent.challenge });
      const agent = withEvents.agents.find((a) => url.endsWith(a.name.toLowerCase()))!.userId;
      callbacks.push({ url, headers, body, listed: bell.locations(agent).map((l) => l.message_id) });
      const answer = callbackAnswers.shift() ?? 200;
      if (answer === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (answer !== 302) return new Response("made-up callback answer", { status: answer });
      // What fetch does with a redirect unless it is told not to follow it.
      return init.redirect === "manual" ? new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }) : fetch("https://elsewhere.test/", init);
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
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock += ms;
    const action = duringSleep;
    duringSleep = undefined;
    await action?.();
  };
  const now = () => clock;
  const open = () => createBell({ config: settings, zulip, store, fetch, sleep, now });
  let bell = open();
  return {
    hooks, reactions, sleeps, callbacks, stored: () => JSON.stringify([...state]), rings: (userId: number) => bell.rings(userId), locations: (userId: number) => bell.locations(userId),
    /** A listener that ends on the first quiet poll, with room for a few retries before it. */
    run: () => listen({ zulip, sleep, now, bell: { cursor: async () => bell.cursor(), heard: (m, q) => bell.heard(m, q) } }, clock + POLL_MS),
    subscribe: (agent: number, url: string, more: object = {}) =>
      bell.subscribe(agent, { name: "mention.created", delivery: { mode: "webhook", url, secret: SECRET }, ...more }, false),
    unsubscribe: (agent: number, url: string) => bell.unsubscribe(agent, { name: "mention.created", delivery: { url } }),
    /** A deploy with another config: the stored state stays. */
    redeploy: (next: Config) => { settings = next; bell = open(); },
    answerCallbacks: (...answers: (number | "timeout")[]) => (callbackAnswers = answers),
    redirectsFollowed: () => redirectsFollowed,
    /** Runs `action` while the next sleep lasts, as another request would. */
    duringNextSleep: (action: () => unknown) => (duringSleep = action),
    crashOnNextSleep: () => (duringSleep = () => { throw new Error("made-up crash"); }),
    advance: (ms: number) => (clock += ms),
    failHook: (times: number) => (hookFailures = times),
    failZulip: (times: number) => (zulipDown = times),
    /** The next `times` requests to `host` stop answering, before their headers or during their body. */
    hang: (host: string, until: "headers" | "body", times = 1) => hangs.set(host, { until, times }),
    /** How many stalled bodies were cancelled; with `fail`, each cancel throws. */
    cancelled: () => cancelled,
    failCancel: () => (failCancel = true),
    refuseTopic: (topic: string) => (badTopic = topic),
    dropQueue: () => { queue++; events = []; pruned = -1; },
    ackElsewhere: () => { pruned = ++eventId; events = []; },
    post(sender_id: number, content: string, over: Partial<Message> = {}) {
      const id = 100 + history.length;
      const m: Message = { id, type: "stream", sender_id, content, subject: "t", stream_id: 5, display_recipient: "team", timestamp: 1_800_000_000 + id, ...over };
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

test("a mention of an mcp agent sends one signed event to its callback, after keeping its location", async () => {
  const h = await connected(withEvents);
  const { result } = (await h.subscribe(DOT, DOT_CALLBACK)) as any;
  const m = h.post(HUMAN, at(DOT) + "secret plan", { display_recipient: "marketing" });
  await h.run();
  expect(h.callbacks.length).toBe(1);
  const [{ url, headers, body, listed }] = h.callbacks as [(typeof h.callbacks)[0]];
  const location = { channel: "marketing", topic: "t", message_id: m.id, sender_id: HUMAN, sender_is_human: true };
  expect(url).toBe(DOT_CALLBACK);
  expect(JSON.parse(body)).toEqual({ eventId: `mention_${m.id}_${DOT}`, name: "mention.created", timestamp: new Date(m.timestamp * 1000).toISOString(), data: location, cursor: null });
  expect([headers.get("content-type"), headers.get("webhook-id"), headers.get("x-mcp-subscription-id")]).toEqual(["application/json", `mention_${m.id}_${DOT}`, result.id]);
  expect(signedWith(SECRET, headers, body)).toBe(true);
  expect(listed).toEqual([m.id]);
  expect(h.locations(DOT)).toEqual([location]);
  expect(h.reactions).toEqual(["bell"]);
  expect(body).not.toContain("secret plan");
});

test("a mention of another agent is not sent to this subscription", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  await h.subscribe(SPARK, SPARK_CALLBACK);
  h.post(HUMAN, at(SPARK));
  h.post(HUMAN, at(GROK) + at(MUSE));
  await h.run();
  expect(h.callbacks.map((c) => [c.url, JSON.parse(c.body).data.message_id])).toEqual([[SPARK_CALLBACK, 101]]);
  expect(h.locations(DOT)).toEqual([]);
});

test("without a subscription, or without mcp configured, an mcp agent's mention is flagged and logged", async () => {
  const h = await connected(withEvents);
  const m = h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks, h.reactions, h.locations(DOT).map((l) => l.message_id)]).toEqual([[], ["warning"], [m.id]]);
  expect(logs.at(-1)).toBe(`ringing Dot for ${m.id}: no subscription`);

  const { mcp, ...unconfigured } = withEvents;
  const bare = await connected(unconfigured);
  const n = bare.post(HUMAN, at(DOT));
  await bare.run();
  expect([bare.callbacks, bare.reactions]).toEqual([[], ["warning"]]);
  expect(logs.at(-1)).toBe(`ringing Dot for ${n.id}: mcp is not configured`);
});

test("a failing callback is retried with the same event ID and fresh signatures, then flagged; the location stays", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.answerCallbacks(500, "timeout", 200);
  const m = h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks.length, h.sleeps.slice(0, 2), h.reactions]).toEqual([3, [5000, 10000], ["bell"]]);
  expect(new Set(h.callbacks.map((c) => c.headers.get("webhook-id")))).toEqual(new Set([`mention_${m.id}_${DOT}`]));
  expect(new Set(h.callbacks.map((c) => c.headers.get("webhook-timestamp"))).size).toBe(3);
  expect(h.callbacks.every((c) => signedWith(SECRET, c.headers, c.body))).toBe(true);

  h.answerCallbacks(500, 503, 502);
  const n = h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks.length, h.reactions]).toEqual([6, ["bell", "warning"]]);
  expect(h.locations(DOT).map((l) => l.message_id)).toEqual([n.id, m.id]);
});

for (const status of [410, 413]) {
  test(`a callback that answers ${status} is not retried`, async () => {
    const h = await connected(withEvents);
    await h.subscribe(DOT, DOT_CALLBACK);
    h.answerCallbacks(status);
    h.post(HUMAN, at(DOT));
    await h.run();
    expect([h.callbacks.length, h.reactions]).toEqual([1, ["warning"]]);
  });
}

test("a callback that redirects has failed, and the redirect is not followed", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.answerCallbacks(302, 302, 302);
  h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks.length, h.redirectsFollowed(), h.reactions]).toEqual([3, 0, ["warning"]]);
});

test("each subscription of the agent gets the event, and one that takes it is enough for the bell", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  await h.subscribe(DOT, `${DOT_CALLBACK}?second=dot`);
  h.answerCallbacks(410);
  h.post(HUMAN, at(DOT));
  await h.run();
  expect(h.callbacks.length).toBe(2);
  expect(h.reactions).toEqual(["bell"]);
});

test("ringing again after a crash sends the same event ID and lists the location once", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.answerCallbacks(500);
  h.crashOnNextSleep();
  const m = h.post(HUMAN, at(DOT));
  await h.run();
  expect(h.callbacks.map((c) => c.headers.get("webhook-id"))).toEqual([`mention_${m.id}_${DOT}`, `mention_${m.id}_${DOT}`]);
  expect(h.locations(DOT).map((l) => l.message_id)).toEqual([m.id]);
  expect(h.reactions).toEqual(["bell"]);
});

test("both loop limits apply to mcp agents, and a stopped ring keeps no location", async () => {
  const h = await connected({ ...withEvents, maxWakesPerHour: 1 });
  await h.subscribe(DOT, DOT_CALLBACK);
  const m = h.post(HUMAN, at(DOT));
  h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks.length, h.reactions, h.locations(DOT).map((l) => l.message_id)]).toEqual([1, ["bell", "octagonal_sign"], [m.id]]);
});

test("an expired subscription gets nothing", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK, { ttlMs: 60_000 });
  h.advance(60_000);
  h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks, h.reactions]).toEqual([[], ["warning"]]);
});

test("a new passphrase, a removed agent, another wake kind or a removed callback host stop delivery at once", async () => {
  const changes: Config[] = [
    { ...withEvents, mcp: { ...withEvents.mcp!, ownerPassphrase: "another made-up passphrase" } },
    { ...withEvents, agents: withEvents.agents.filter((a) => a.userId !== DOT) },
    { ...withEvents, agents: withEvents.agents.map((a) => (a.userId === DOT ? { ...a, wake: { kind: "poll", token: "made-up-dot-token" } } : a)) },
    { ...withEvents, mcp: { ...withEvents.mcp!, callbackHosts: ["other-callback.test"] } },
  ];
  for (const change of changes) {
    const h = await connected(withEvents);
    await h.subscribe(DOT, DOT_CALLBACK);
    h.redeploy(change);
    h.post(HUMAN, at(DOT));
    await h.run();
    h.redeploy(withEvents);
    h.post(HUMAN, at(DOT));
    await h.run();
    expect(h.callbacks).toEqual([]);
  }
});

test("after a new secret both secrets sign for a while, then only the new one", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  await h.subscribe(DOT, DOT_CALLBACK, { delivery: { mode: "webhook", url: DOT_CALLBACK, secret: NEW_SECRET } });
  h.post(HUMAN, at(DOT));
  await h.run();
  h.advance(3_600_000);
  h.post(HUMAN, at(DOT));
  await h.run();
  const [rotating, rotated] = h.callbacks as [(typeof h.callbacks)[0], (typeof h.callbacks)[0]];
  expect([signedWith(SECRET, rotating.headers, rotating.body), signedWith(NEW_SECRET, rotating.headers, rotating.body)]).toEqual([true, true]);
  expect([signedWith(SECRET, rotated.headers, rotated.body), signedWith(NEW_SECRET, rotated.headers, rotated.body)]).toEqual([false, true]);
});

test("a renewal after the rotation drops the old secret from storage", async () => {
  const h = await connected(withEvents);
  const renew = () => h.subscribe(DOT, DOT_CALLBACK, { delivery: { mode: "webhook", url: DOT_CALLBACK, secret: NEW_SECRET } });
  await h.subscribe(DOT, DOT_CALLBACK);
  await renew();
  expect(h.stored()).toContain(SECRET);
  h.advance(3_600_000);
  await renew();
  expect([h.stored().includes(SECRET), h.stored().includes(NEW_SECRET)]).toEqual([false, true]);
});

test("an unsubscribed callback gets nothing more", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.post(HUMAN, at(DOT));
  await h.run();
  await h.unsubscribe(DOT, DOT_CALLBACK);
  h.post(HUMAN, at(DOT));
  await h.run();
  expect([h.callbacks.length, h.reactions]).toEqual([1, ["bell", "warning"]]);
});

test("secrets and callback addresses never reach the log", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.answerCallbacks(500, "timeout", 302, 200);
  h.post(HUMAN, at(DOT));
  h.post(HUMAN, at(DOT));
  await h.run();
  for (const secret of [SECRET, SECRET.slice(6), "callback.test", "made-up callback answer"]) expect(logs.join("\n")).not.toContain(secret);
});

test("each retry uses the subscription as it is stored then, and stops when it has ended", async () => {
  const THIRD_SECRET = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
  const changes: [string, (h: Awaited<ReturnType<typeof connected>>) => unknown, number][] = [
    ["unsubscribed", (h) => h.unsubscribe(DOT, DOT_CALLBACK), 1],
    ["expired", (h) => h.advance(DAY_MS), 1],
    ["renewed with a new secret", (h) => h.subscribe(DOT, DOT_CALLBACK, { delivery: { mode: "webhook", url: DOT_CALLBACK, secret: THIRD_SECRET } }), 3],
  ];
  for (const [change, during, attempts] of changes) {
    const h = await connected(withEvents);
    await h.subscribe(DOT, DOT_CALLBACK);
    h.answerCallbacks(500, 500, 500);
    h.duringNextSleep(() => during(h));
    h.post(HUMAN, at(DOT));
    await h.run();
    expect([change, h.callbacks.length, h.reactions]).toEqual([change, attempts, ["warning"]]);
    if (attempts === 3) expect(signedWith(THIRD_SECRET, h.callbacks[1]!.headers, h.callbacks[1]!.body)).toBe(true);
  }
});

test("concurrent renewals with new secrets keep both of them signing", async () => {
  const THIRD_SECRET = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.advance(DAY_MS - 3_600_000);
  await h.subscribe(DOT, DOT_CALLBACK);
  // Still subscribed, but the challenge it passed is older than a day, so both renewals send one.
  h.advance(2 * 3_600_000);
  await Promise.all([NEW_SECRET, THIRD_SECRET].map((secret) => h.subscribe(DOT, DOT_CALLBACK, { delivery: { mode: "webhook", url: DOT_CALLBACK, secret } })));
  h.post(HUMAN, at(DOT));
  await h.run();
  const [event] = h.callbacks as [(typeof h.callbacks)[0]];
  expect([signedWith(NEW_SECRET, event.headers, event.body), signedWith(THIRD_SECRET, event.headers, event.body)]).toEqual([true, true]);
});

test("maxAgentTurns stops an mcp agent too, and keeps no location", async () => {
  const h = await connected({ ...withEvents, maxAgentTurns: 1 });
  await h.subscribe(DOT, DOT_CALLBACK);
  h.post(GROK, at(DOT));
  await h.run();
  expect([h.callbacks, h.reactions, h.locations(DOT)]).toEqual([[], ["octagonal_sign"], []]);
});

test("no timer is left after a webhook rings or fails", async () => {
  const h = await connected();
  const timers = fakeTimers();
  try {
    h.failHook(1);
    h.post(HUMAN, at(GROK));
    await h.run();
    expect([h.hooks.length, h.reactions]).toEqual([1, ["bell"]]);
    expect(timers.started()).toBeGreaterThan(0);
    expect(timers.pending()).toEqual([]);
  } finally {
    timers.restore();
  }
});

test("no timer is left after an event callback takes, refuses or fails an event, or answers a challenge", async () => {
  const h = await connected(withEvents);
  const timers = fakeTimers();
  try {
    await h.subscribe(DOT, DOT_CALLBACK);
    h.answerCallbacks(500, "timeout", 200);
    h.post(HUMAN, at(DOT));
    await h.run();
    expect([h.callbacks.length, h.reactions]).toEqual([3, ["bell"]]);
    expect(timers.started()).toBeGreaterThan(0);
    expect(timers.pending()).toEqual([]);
  } finally {
    timers.restore();
  }
});

test("no timer is left after Zulip answers or fails", async () => {
  const h = await connected();
  const timers = fakeTimers();
  try {
    h.post(HUMAN, at(MUSE));
    h.failZulip(1);
    await h.run();
    expect(h.rings(MUSE)).toBe(1);
    expect(timers.started()).toBeGreaterThan(0);
    expect(timers.pending()).toEqual([]);
  } finally {
    timers.restore();
  }
});

test("a webhook that never answers times out after 30 s and is retried; one whose body stalls has rung", async () => {
  const h = await connected();
  const timers = fakeTimers();
  try {
    h.hang("grok.test", "headers");
    const m = h.post(HUMAN, at(GROK));
    await timers.firing(h.run);
    expect([h.hooks.length, h.reactions]).toEqual([1, ["bell"]]);
    expect(timers.fired).toContain(30_000);
    expect(logs).toContain(`ringing Grok for ${m.id}: TimeoutError: The operation was aborted due to timeout`);

    h.hang("grok.test", "body");
    const n = h.post(HUMAN, at(GROK));
    await timers.firing(h.run);
    expect(h.reactions).toEqual(["bell", "bell"]);
    expect(logs.at(-1)).toBe(`rang Grok for ${n.id}`);
  } finally {
    timers.restore();
  }
});

test("the unread answer of a webhook or an event callback is cancelled, and a failing cancel still rings", async () => {
  const h = await connected(withEvents);
  await h.subscribe(DOT, DOT_CALLBACK);
  h.hang("grok.test", "body");
  h.hang("callback.test", "body");
  h.post(HUMAN, at(GROK) + at(DOT));
  await h.run();
  expect([h.reactions, h.cancelled()]).toEqual([["bell"], 2]);

  h.failCancel();
  h.hang("grok.test", "body");
  h.post(HUMAN, at(GROK));
  await h.run();
  expect([h.reactions, h.cancelled()]).toEqual([["bell", "bell"], 3]);
});

test("a callback that never answers, or stalls in its body, fails the challenge with timeout after 10 s", async () => {
  for (const until of ["headers", "body"] as const) {
    const h = harness(withEvents);
    const timers = fakeTimers();
    try {
      h.hang("callback.test", until);
      const answer = (await timers.firing(() => h.subscribe(DOT, DOT_CALLBACK))) as any;
      expect([until, answer.error?.data]).toEqual([until, { reason: "timeout" }]);
      expect(timers.fired).toContain(10_000);
    } finally {
      timers.restore();
    }
  }
});

test("an event callback that never answers times out after 10 s and is retried; one whose body stalls has taken the event", async () => {
  const h = await connected(withEvents);
  const { result } = (await h.subscribe(DOT, DOT_CALLBACK)) as any;
  const timers = fakeTimers();
  try {
    h.hang("callback.test", "headers");
    const m = h.post(HUMAN, at(DOT));
    await timers.firing(h.run);
    expect([h.callbacks.length, h.reactions]).toEqual([1, ["bell"]]);
    expect(timers.fired).toContain(10_000);
    expect(logs).toContain(`ringing Dot for ${m.id} through ${result.id}: Error: timeout`);

    h.hang("callback.test", "body");
    h.post(HUMAN, at(DOT));
    await timers.firing(h.run);
    expect([h.callbacks.length, h.reactions]).toEqual([1, ["bell", "bell"]]);
  } finally {
    timers.restore();
  }
});

test("a Zulip poll that never answers, or stalls in its body, times out with its own wait and is tried again", async () => {
  for (const [until, logged] of [["headers", "TimeoutError: The operation was aborted due to timeout"], ["body", "Error: Zulip GET /events failed: 200 "]] as const) {
    const h = await connected();
    const timers = fakeTimers();
    try {
      h.hang("zulip.test", until);
      h.post(HUMAN, at(GROK));
      await timers.firing(h.run);
      expect([until, h.hooks.length]).toEqual([until, 1]);
      expect(timers.fired).toContain(POLL_MS);
      expect(logs).toContain(logged);
    } finally {
      timers.restore();
    }
  }
});
