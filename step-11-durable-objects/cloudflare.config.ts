import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-11",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		// One UserState Durable Object per signed-in user (src/state/user-state.ts), SQLite-backed.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.mirealliora.workers.dev"),
			// Write calls (every tool that is not read-only) allowed per user per minute.
			// The binding the code uses: env.USER_STATE.getByName(...). The class itself is declared in exports above.
			USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" }),
			WRITE_RATE_LIMIT: bindings.text("20"),
			CIMD_ALLOWED_HOSTS: bindings.text("claude.ai,claude.com,chatgpt.com,openai.com"),
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "94047b73-0cfb-4112-acea-94e150f6a86b",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "1b83673670504886b2d38624fdd66fb3",
			}),
			HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
				id: "bf584c4da16e48ada6e3cd0f534b20c7",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "e7f4b36d4db4413e81918b95bccee844",
			}),
			// A secret: its value is never in this file (.dev.vars locally, `cf workers secrets update` deployed).
			BETTER_AUTH_SECRET: bindings.secret(),
			AI: bindings.ai({}),
		},
	},
});
