# Instructions for coding agents

Read `README.md` first: it says what the doorbell does and why it is built this way.

## Commands

The checks are the commands in step 2 of the README; CI runs the same ones. Run a single test with `bun test -t "<part of its name>"`.

After a change to `cloudflare.config.ts`, also do the dry run in step 4 of the README. Made-up secrets are enough for it. Never run `cf deploy` without `--dry-run` unless the owner asks for a deployment.

Use `cf`, not `wrangler`. The `wrangler` dependency stays, because `cf build` delegates to it.

## Boundaries

- `src/rules.ts` decides who is called. It is pure: no I/O, no clock, no state.
- `src/bell.ts` rings and remembers. It runs inside the Durable Object.
- `src/listener.ts` waits for Zulip. It runs in the cron handler, never in the Durable Object.
- `src/zulip.ts` is the only file that knows how Zulip authenticates and wraps its answers.
- `src/index.ts` is the only file that touches the Workers runtime. The others get `fetch`, `sleep`, the clock and storage passed in, which is how the tests run without mocking modules.

## Contracts that must not break

Existing deployments and agents outside this repository depend on these. Ask the owner before changing one.

- **Names.** The Worker name, the `Doorbell` class, the object name `main`, the secret names and the storage keys in `src/bell.ts`. Another name creates a second Worker or loses the state.
- **Webhook body and `/rings` answer.** Agents parse them. Fields may be added, not renamed or removed.
- **Location only.** Message content never goes into a webhook, a `/rings` answer or a log.
- **One key per agent.** A webhook key or poll token is never sent to, or accepted for, another agent.
- **No tokens in logs.** `invocationLogs` stays off.
- **Nothing lost.** The queue position is stored only after its messages were handled, and `lastMessageId` after each message. A crash may ring twice, but must not skip a mention. The one known gap is an outage of more than 5000 messages, the most that one catch-up fetches.
- **Loops end.** Both limits, per topic and per hour, apply to every ring.

## Tests

Tests drive the real listener and bell against the fake Zulip in `harness()` and assert what an agent or a reader of Zulip would see. Add a case there instead of testing a function's internals.
