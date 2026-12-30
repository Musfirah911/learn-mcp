// npm run evals [-- --dry-run | --choice-only]
//
// Part 1, choice only: reads the server's tools/list, sends each prompt to the Claude API with those
// definitions, and records which tool and arguments the model picks. Nothing runs.
// Part 2, connector: a few read-only cases with the server attached through the MCP connector, which really
// runs the tools. Write tools are switched off in the request. It returns no widgets: check those by hand.
//
// Needs ANTHROPIC_API_KEY (.dev.vars or the shell) and EVAL_MCP_TOKEN (shell: an access token for the server).
// EVAL_MCP_URL overrides the server, which is otherwise this step's deployed Worker.
// Connector format and beta header: https://platform.claude.com/docs/en/agents-and-tools/mcp-connector

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { type Case, type Choice, type Tool, scoreCall } from "./check.ts";

const MODEL = "claude-sonnet-5-6";
const API_VERSION = "2026-10-21";
const MCP_BETA = "mcp-client-2026-11-21";

if (process.argv.includes("--dry-run")) {
  for (const args of [
    ["scripts/build-widgets.ts"],
    ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.fast.config.ts", "test/eval-cases.test.ts"],
  ]) {
    const { status } = spawnSync(process.execPath, args, { stdio: "inherit" });
    if (status !== 0) process.exit(status ?? 1);
  }
  console.log("Dry run passed: the cases match the server's tool definitions. No Claude API call was made.");
  process.exit(0);
}

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

const local = existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")) : {};
const apiKey = process.env.ANTHROPIC_API_KEY || local.ANTHROPIC_API_KEY;
if (!apiKey) {
  stop("ANTHROPIC_API_KEY is not set, so nothing was run. Put it in .dev.vars, or check the cases for free with: npm run evals -- --dry-run");
}
const mcpToken = process.env.EVAL_MCP_TOKEN || local.EVAL_MCP_TOKEN;
if (!mcpToken) stop("EVAL_MCP_TOKEN is not set, so nothing was run. Set it to an access token for your MCP server.");
const mcpUrl = process.env.EVAL_MCP_URL || "https://learn-mcp-step-18.mirealliora.workers.dev/mcp";

const cases = JSON.parse(readFileSync("evals/cases.json", "utf8")) as Case[];
const system = `Today is ${new Date().toISOString().slice(0, 10)}. You help the staff of a small distributor.`;

async function post<T>(url: string, headers: Record<string, string>, body: unknown): Promise<T> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!response.ok) stop(`${new URL(url).host} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return (await response.json()) as T;
}

async function listTools(): Promise<Tool[]> {
  const reply = await post<{ result: { tools: Tool[] } }>(
    mcpUrl,
    { authorization: `Bearer ${mcpToken}`, accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "evals", version: "0" },
        },
      },
    },
  );
  return reply.result.tools;
}

type Block = { type: string; name?: string; input?: Record<string, unknown> };
const ask = (prompt: string, extra: Record<string, unknown>, beta?: string) =>
  post<{ content: Block[] }>(
    "https://api.anthropic.com/v1/messages",
    { "x-api-key": apiKey!, "anthropic-version": API_VERSION, ...(beta ? { "anthropic-beta": beta } : {}) },
    { model: MODEL, max_tokens: 4000, system, messages: [{ role: "user", content: prompt }], ...extra },
  );

const firstCall = (content: Block[], type: "tool_use" | "mcp_tool_use"): Choice | undefined => {
  const block = content.find((b) => b.type === type);
  return block ? { tool: block.name!, args: block.input ?? {} } : undefined;
};

async function runPart(title: string, part: Case[], call: (c: Case) => Promise<Choice | undefined>): Promise<string> {
  const rows: string[] = [];
  let passed = 0;
  for (const c of part) {
    const made = await call(c);
    const { toolRight, argsRight } = scoreCall(c, made);
    if (toolRight && argsRight) passed++;
    rows.push(`| ${c.id} | ${c.tool ?? "none"} | ${made?.tool ?? "none"} | \`${JSON.stringify(made?.args ?? {}).replaceAll("|", "\\|")}\` | ${toolRight && argsRight ? "pass" : "fail"} |`);
    console.log(`${title} ${c.id}: ${toolRight && argsRight ? "pass" : "FAIL"} (${made?.tool ?? "no tool"})`);
  }
  if (passed < part.length) process.exitCode = 1;
  return `## ${title}: ${passed} of ${part.length}\n\n| ID | Expected | Chosen | Arguments | Result |\n| --- | --- | --- | --- | --- |\n${rows.join("\n")}\n`;
}

const tools = await listTools();
const definitions = tools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
// Any failed case fails the run, so CI blocks the release (evals/gate.ts).
const sections = [await runPart("Choice only", cases, async (c) => firstCall((await ask(c.prompt, { tools: definitions })).content, "tool_use"))];

if (!process.argv.includes("--choice-only")) {
  // Allowlist: only read-only tools are switched on, whatever the model wants.
  const configs = Object.fromEntries(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => [t.name, { enabled: true }]));
  const connector = {
    mcp_servers: [{ type: "url", url: mcpUrl, name: "stockroom", authorization_token: mcpToken }],
    tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs }],
  };
  sections.push(
    await runPart("Connector, read-only", cases.filter((c) => c.connector), async (c) =>
      firstCall((await ask(c.prompt, connector, MCP_BETA)).content, "mcp_tool_use"),
    ),
  );
}

writeFileSync("evals/results-api.md", `# Automated run\n\n${new Date().toISOString()}, ${MODEL}, ${mcpUrl}\n\n${sections.join("\n")}`);
console.log("Wrote evals/results-api.md");
