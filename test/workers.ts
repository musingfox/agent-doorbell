import { mock } from "bun:test";

// The OAuth library imports this Workers module only to recognise WorkerEntrypoint handlers, which this project does not use.
mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
