import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.mirealliora.workers.dev"),
			CIMD_ALLOWED_HOSTS: bindings.text("claude.ai,claude.com,chatgpt.com,openai.com"),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-09-auth",
				id: "PLACEHOLDER-d1-id-from-d1-create",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "PLACEHOLDER-hyperdrive-id",
			}),
			HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
				id: "PLACEHOLDER-hyperdrive-enterprise-id",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "PLACEHOLDER-kv-id",
			}),
			// A secret: its value is never in this file (.dev.vars locally, `cf workers secrets update` deployed).
			BETTER_AUTH_SECRET: bindings.secret(),
			AI: bindings.ai({}),
		},
	},
});
