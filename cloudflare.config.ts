import { bindings, defineConfig, exports, triggers } from "cf/config";

// From the environment, so that a deployer's domain never enters this public repository.
const { DOORBELL_ROUTE, DOORBELL_ZONE } = process.env;

export default defineConfig({
	worker: {
		name: "zulip-doorbell",
		compatibilityDate: "2026-12-17",
		entrypoint: "src/index.ts",
		// No public address by default: the listener only calls out. /rings and /mcp
		// are unreachable until DOORBELL_ROUTE, or an edit here, exposes them.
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
			// Grants, clients and hashed tokens for /mcp; workers-oauth-provider requires KV under this name.
			OAUTH_KV: bindings.kv(),
		},
		// Each run listens until the next one starts; see LISTEN_MS in src/index.ts.
		triggers: [
			triggers.scheduled({ schedule: "*/5 * * * *" }),
			...(DOORBELL_ROUTE ? [triggers.fetch({ pattern: DOORBELL_ROUTE, zone: DOORBELL_ZONE || undefined })] : []),
		],
	},
});
