import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-17",
		compatibilityDate: "2026-12-26",
		entrypoint: "src/index.ts",
		// Workers Logs and traces, both on the free plan (OBSERVABILITY.md).
		observability: {
			enabled: true,
			// Sign-in and webhook URLs can carry codes and keys after the "?", so it is cut from logs and traces.
			redactQueryString: true,
			// No automatic line per request: it would record URLs and headers. Our own lines say what happened.
			logs: { enabled: true, invocationLogs: false, headSamplingRate: 1, persist: true },
			traces: { enabled: true, headSamplingRate: 1, persist: true },
		},
		// One UserState Durable Object per signed-in user (src/state/user-state.ts), SQLite-backed.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// generate_sales_report, the year-end sales report (class in src/reports/workflow.ts). The name is the
			// Workflow's identity in the account, so it carries the step number and never collides with an earlier step's.
			SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-17-generate_sales_report" }),
		},
		// Consumer: this Worker's queue() handler gets the import messages (src/index.ts).
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-17-order-imports",
				// Small on purpose: Workers Free allows 10 ms of CPU per invocation, and a message holds up to 50 rows.
				maxBatchSize: 2,
				// Don't hold a lone message more than 5 seconds waiting for a second one.
				maxBatchTimeout: 5,
				// One invocation at a time, so an import never floods Neon.
				maxConcurrency: 1,
				// Three more tries, 30 seconds apart, give a sleeping or busy database time to recover.
				maxRetries: 3,
				retryDelay: 30,
				// After the last retry the message moves here instead of being deleted.
				deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
			}),
			// The dead-letter queue's consumer marks the rows of a message that ran out of retries as failed.
			// It has no dead-letter queue of its own: after its retries a message is dropped.
			triggers.queue({
				name: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 5,
				retryDelay: 60,
			}),
		],
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.mirealliora.workers.dev"),
			// Write calls (every tool that is not read-only) allowed per user per minute.
			// The binding the code uses: env.USER_STATE.getByName(...). The class itself is declared in exports above.
			USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-17", exportName: "UserState" }),
			WRITE_RATE_LIMIT: bindings.text("20"),
			// Read calls (every read-only tool, and events/poll) allowed per user per minute. A tool marked heavy counts as 4.
			READ_RATE_LIMIT: bindings.text("120"),
			// Caps on the public doors (src/auth/abuse.ts), per rolling hour. Registration is one cap for the whole server
			// (Claude and ChatGPT use CIMD when they can, so this only limits the fallback); sign-up is per address.
			REGISTRATION_CAP_PER_HOUR: bindings.text("200"),
			SIGNUP_CAP_PER_HOUR: bindings.text("20"),
			CIMD_ALLOWED_HOSTS: bindings.text("claude.ai,claude.com,chatgpt.com,openai.com"),
			// No new D1 database (free-plan limit of 10): this is step 13's sign-in database, shared with steps 13, 15 and 16. That is
			// why BETTER_AUTH_SECRET must be the same value as step 13's, and why this step runs no D1 migrations.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-13-auth",
				id: "7b103f5f-4868-4546-acee-21b5d9544dd3",
			}),
			// No new Hyperdrives (free-plan limit): both reuse earlier configs, so the deployed Worker reads the step-11 Neon branch.
			HYPERDRIVE: bindings.hyperdrive({
				id: "1b83673670504886b2d38624fdd66fb3",
			}),
			HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
				id: "bf584c4da16e48ada6e3cd0f534b20c7",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "73d496daf73c40d0a008b5dfaae41be7",
			}),
			// A secret: its value is never in this file (.dev.vars locally, `cf workers secrets update` deployed).
			BETTER_AUTH_SECRET: bindings.secret(),
			// Seals the confirmation a destructive tool asks for (src/confirm/gate.ts): an HMAC key, at least 32 bytes.
			// Its own secret, never BETTER_AUTH_SECRET, because steps 13, 15 and 16 share that one.
			REQUEST_STATE_SECRET: bindings.secret(),
			AI: bindings.ai({}),
			// Producer: bulk_import_orders sends import messages with env.ORDER_IMPORTS.sendBatch(...).
			ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-17-order-imports" }),
			// start_sales_report creates runs with env.SALES_REPORT.create(...); get_report_status and approve_report look one up with .get(id).
			// The name must match the one in exports above.
			SALES_REPORT: bindings.workflow({
				name: "learn-mcp-step-17-generate_sales_report",
				worker: "learn-mcp-step-17",
				exportName: "SalesReportWorkflow",
			}),
		},
	},
});
