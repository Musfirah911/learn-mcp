import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-10",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-10.mirealliora.workers.dev"),
			CIMD_ALLOWED_HOSTS: bindings.text("claude.ai,claude.com,chatgpt.com,openai.com"),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-10-auth",
				id: "66f3e23b-116a-45d8-92a8-96c6b02ee305",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "14baac63f07a43d5a49af2304339028a",
			}),
			HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
				id: "bf584c4da16e48ada6e3cd0f534b20c7",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "abf6ea6dc39e45a7a0890655dc235cd2",
			}),
			// A secret: its value is never in this file (.dev.vars locally, `cf workers secrets update` deployed).
			BETTER_AUTH_SECRET: bindings.secret(),
			AI: bindings.ai({}),
		},
	},
});
