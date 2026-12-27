import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "zulip-doorbell",
		compatibilityDate: "2026-12-17",
		entrypoint: "src/index.ts",
		// No public address: the listener only calls out. /rings is unreachable
		// until an agent that has to poll needs it.
		workersDev: false,
		previewUrls: false,
		// Invocation logs record URLs, and /rings has its token in the URL.
		observability: { enabled: true, logs: { invocationLogs: false } },
		exports: { Doorbell: exports.durableObject({ storage: "sqlite" }) },
		env: {
			DOORBELL: bindings.durableObject({ worker: "zulip-doorbell", exportName: "Doorbell" }),
			// JSON, see Config in src/rules.ts. Holds each agent's own webhook key or poll token.
			CONFIG: bindings.secret(),
			ZULIP_BOT_KEY: bindings.secret(),
		},
		// Each run listens until the next one starts; see LISTEN_MS in src/index.ts.
		triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
	},
});
