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
- `src/mcp.ts` answers MCP requests. It knows nothing about tokens.
- `src/events.ts` keeps the MCP event subscriptions and signs what is sent to their callbacks. It runs inside the Durable Object.
- `src/oauth.ts` signs the owner in and checks tokens, through `@cloudflare/workers-oauth-provider`. The agent a token reads comes only from its grant.
- `src/index.ts` is the only file that touches the Workers runtime. The others get `fetch`, `sleep`, the clock and storage passed in, which is how the tests run without mocking modules.

## Contracts that must not break

Existing deployments and agents outside this repository depend on these. Ask the owner before changing one.

- **Names.** The Worker name, the `Doorbell` class, the object name `main`, the secret names, the `OAUTH_KV` binding, the storage keys in `src/bell.ts`, `src/events.ts` and `src/oauth.ts`, and the event name `mention.created`. Another name creates a second Worker or loses the state.
- **Webhook body, `/rings` answer, `list_rings` result and event data.** Agents and MCP clients parse them. Fields may be added, not renamed or removed.
- **Location only.** Message content never goes into a webhook, a `/rings` answer, an MCP answer or event, storage or a log.
- **One key per agent.** A webhook key, poll token or MCP token is never sent to, or accepted for, another agent, and a subscription gets only its own agent's events.
- **No tokens in logs.** Nor the owner's passphrase, the consent form, an event secret, a callback URL or what a callback answered. `invocationLogs` stays off.
- **Nothing lost.** The queue position is stored only after its messages were handled, and `lastMessageId` after each message. A crash may ring twice, but must not skip a mention. The one known gap is an outage of more than 5000 messages, the most that one catch-up fetches.
- **Loops end.** Both limits, per topic and per hour, apply to every ring.

## Tests

Tests drive the real listener and bell against the fake Zulip in `harness()` and assert what an agent or a reader of Zulip would see. Add a case there instead of testing a function's internals.

`test/mcp.test.ts` drives `serveOAuth` the same way, with a fake KV, the owner's browser steps done by hand and the official MCP client. Bun cannot load `cloudflare:workers`, so `test/workers.ts` stands in for the one class the OAuth library imports from it.

`bun run e2e` runs the whole path on the local dev server: the official MCP client signing in and subscribing to events, a fake Zulip, a cron run that rings, and a callback that checks the challenge and signatures with the `standardwebhooks` package. The MCP Inspector's command line cannot subscribe with webhook delivery, so the official client stands in for it. It needs Node.js like `cf`, and is not part of CI. Run it after changing `src/oauth.ts`, `src/mcp.ts`, `src/events.ts` or `src/index.ts`.
