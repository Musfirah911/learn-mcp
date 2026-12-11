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
				id: "c7d94f8d-320f-4273-91b3-2bd9f71bf6c3",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "e4bdff9cb708436096dad519b4ad3179",
			}),
			HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
				id: "3d88c21653af48f3a2128e6fab5678e1",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "f0ab15546380427aaf3059bf7bd40436",
			}),
			// A secret: its value is never in this file (.dev.vars locally, `cf workers secrets update` deployed).
			BETTER_AUTH_SECRET: bindings.secret(),
			AI: bindings.ai({}),
		},
	},
});
