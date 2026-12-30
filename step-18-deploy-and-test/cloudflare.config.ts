import { bindings, defineConfig, exports, triggers } from "cf/config";

// Three modes, chosen with --mode (plan.md):
//   development  local only (`npm run dev`); "test" is the same, for Vitest
//   staging      learn-mcp-step-18-staging: its own everything, sign-in data and business data in Neon, no D1, no Hyperdrive
//   production   learn-mcp-step-18: step 17's D1, KV and Hyperdrives
// A missing or unknown mode throws, so nothing is ever built for production by accident.

// The learn-mcp-step-18-staging-settings namespace.
const STAGING_KV_ID = "c0bfe1cb9da14e279c57bd96b54ee968";

// For local modes only: the IDs name the local simulation and match no real resource.
const LOCAL_D1_ID = "00000000-0000-0000-0000-000000000000";
const LOCAL_ID = "00000000000000000000000000000000";

export default defineConfig(({ mode }) => {
	if (mode !== "development" && mode !== "test" && mode !== "staging" && mode !== "production") {
		throw new Error(`Unknown mode "${mode}". Use --mode development, staging or production.`);
	}
	const staging = mode === "staging";
	const production = mode === "production";

	const worker = production ? "learn-mcp-step-18" : staging ? "learn-mcp-step-18-staging" : "learn-mcp-step-18-dev";
	// Local queues and the local Workflow keep production's names, which the code and tests know (src/imports/schema.ts).
	const prefix = staging ? "learn-mcp-step-18-staging" : "learn-mcp-step-18";
	const queue = `${prefix}-order-imports`;
	const deadLetterQueue = `${prefix}-order-imports-dlq`;
	const workflow = `${prefix}-generate_sales_report`;

	// Both environments that are deployed use this; only the storage behind sign-in and business data differs.
	const env = {
		BETTER_AUTH_URL: bindings.text(`https://${worker}.mirealliora.workers.dev`),
		// The mode switch (src/db/stores.ts): where sign-in and business data are reached.
		SIGN_IN_STORE: bindings.text(staging ? "postgres" : "d1"),
		// The binding the code uses: env.USER_STATE.getByName(...). The class itself is declared in exports below.
		USER_STATE: bindings.durableObject({ worker, exportName: "UserState" }),
		// Write calls (every tool that is not read-only) allowed per user per minute.
		WRITE_RATE_LIMIT: bindings.text("20"),
		// Read calls (every read-only tool, and events/poll) allowed per user per minute. A tool marked heavy counts as 4.
		READ_RATE_LIMIT: bindings.text("120"),
		// Caps on the public doors (src/auth/abuse.ts), per rolling hour. Registration is one cap for the whole server
		// (Claude and ChatGPT use CIMD when they can, so this only limits the fallback); sign-up is per address.
		REGISTRATION_CAP_PER_HOUR: bindings.text("200"),
		SIGNUP_CAP_PER_HOUR: bindings.text("20"),
		CIMD_ALLOWED_HOSTS: bindings.text("claude.ai,claude.com,chatgpt.com,openai.com"),
		SETTINGS_CACHE: bindings.kv({ id: production ? "73d496daf73c40d0a008b5dfaae41be7" : staging ? STAGING_KV_ID : LOCAL_ID }),
		// Secrets: their values are never in this file (.dev.vars locally, a secrets file from CI when deployed).
		BETTER_AUTH_SECRET: bindings.secret(),
		// Seals the confirmation a destructive tool asks for (src/confirm/gate.ts): an HMAC key, at least 32 bytes.
		REQUEST_STATE_SECRET: bindings.secret(),
		AI: bindings.ai({}),
		// Producer: bulk_import_orders sends import messages with env.ORDER_IMPORTS.sendBatch(...).
		ORDER_IMPORTS: bindings.queue({ name: queue }),
		// start_sales_report creates runs with env.SALES_REPORT.create(...). The name must match the one in exports below.
		SALES_REPORT: bindings.workflow({ name: workflow, worker, exportName: "SalesReportWorkflow" }),
	};

	// Production and local modes. Production reuses step 17's resources: no new D1 database (free-plan limit of 10),
	// so this is step 13's sign-in database and BETTER_AUTH_SECRET must be step 13's value. No migrations here.
	const d1AndHyperdrive = {
		AUTH_DB: bindings.d1({ name: "learn-mcp-step-13-auth", id: production ? "7b103f5f-4868-4546-acee-21b5d9544dd3" : LOCAL_D1_ID }),
		HYPERDRIVE: bindings.hyperdrive({ id: production ? "1b83673670504886b2d38624fdd66fb3" : LOCAL_ID }),
		HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({ id: production ? "bf584c4da16e48ada6e3cd0f534b20c7" : LOCAL_ID }),
	};

	// Staging: direct connections to the `staging` branch of the Neon test project.
	// Read only by src/db/stores.ts, and only when SIGN_IN_STORE is "postgres".
	const neonSecrets = {
		AUTH_DATABASE_URL: bindings.secret(),
		STAGING_DATABASE_URL: bindings.secret(),
		STAGING_DATABASE_URL_ENTERPRISE_1: bindings.secret(),
	};

	return {
		worker: {
			name: worker,
			compatibilityDate: "2026-12-26",
			entrypoint: "src/index.ts",
			// A custom domain would go here, for production only, with BETTER_AUTH_URL changed to match:
			// domains: production ? ["<your hostname>"] : [],
			// Workers Logs and traces, both on the free plan (OBSERVABILITY.md).
			observability: {
				enabled: true,
				// Sign-in and webhook URLs can carry codes and keys after the "?", so it is cut from logs and traces.
				redactQueryString: true,
				// No automatic line per request: it would record URLs and headers. Our own lines say what happened.
				logs: { enabled: true, invocationLogs: false, headSamplingRate: 1, persist: true },
				traces: { enabled: true, headSamplingRate: 1, persist: true },
			},
			exports: {
				// One UserState Durable Object per signed-in user (src/state/user-state.ts), SQLite-backed.
				UserState: exports.durableObject({ storage: "sqlite" }),
				// generate_sales_report, the year-end sales report (class in src/reports/workflow.ts).
				SalesReportWorkflow: exports.workflow({ name: workflow }),
			},
			// Consumer: this Worker's queue() handler gets the import messages (src/index.ts).
			triggers: [
				triggers.queue({
					name: queue,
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
					deadLetterQueue,
				}),
				// The dead-letter queue's consumer marks the rows of a message that ran out of retries as failed.
				// It has no dead-letter queue of its own: after its retries a message is dropped.
				triggers.queue({
					name: deadLetterQueue,
					maxBatchSize: 5,
					maxBatchTimeout: 5,
					maxConcurrency: 1,
					maxRetries: 5,
					retryDelay: 60,
				}),
			],
			// Typed as production's, which is what the code reads today: `cf workers types` can't pick a mode, and a union
			// would make every binding optional. So the types don't warn that staging lacks D1 and Hyperdrive.
			env: (staging ? { ...env, ...neonSecrets } : { ...env, ...d1AndHyperdrive }) as typeof env & typeof d1AndHyperdrive,
		},
	};
});
