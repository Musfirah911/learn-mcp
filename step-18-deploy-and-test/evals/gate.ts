// npm run evals:gate: may this commit go to production?
//
// With ANTHROPIC_API_KEY it runs the automated evals (evals/run.ts) against EVAL_MCP_URL; any failed case blocks.
// Without it, it checks evals/release.json, a record of prompts run by hand against staging, and says so.
// It never reports an automated pass that did not happen.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { type ManualRecord, GATE_CASES, manualProblems } from "./gate-rules.ts";

const PREVIOUS = "../step-17-testing-and-observability";

// Everything that shapes what a model or a person sees of the tools.
const TOOL_SURFACE = [
  "src/server.ts", "src/tools", "src/skills", "skills", "src/sales", "src/widgets", "widgets",
  "src/tenant/tool.ts", "src/reports/schema.ts", "src/events/schema.ts",
];

function files(root: string, path: string): string[] {
  const full = `${root}/${path}`;
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full)
    .filter((name) => name !== "dist" && name !== "node_modules")
    .flatMap((name) => files(root, `${path}/${name}`));
}

// The step number and line endings are the only differences a copy is allowed.
const text = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n").replace(/step-1[78]/g, "step-NN");

function toolsMatchStep17(): boolean {
  if (!existsSync(PREVIOUS)) return false; // can't compare: ask for all 30
  const list = (root: string) => TOOL_SURFACE.flatMap((p) => files(root, p)).sort();
  const here = list(".");
  if (here.join() !== list(PREVIOUS).join()) return false;
  const versions = (root: string) => JSON.stringify((JSON.parse(readFileSync(`${root}/package.json`, "utf8")) as { dependencies: unknown }).dependencies);
  return versions(".") === versions(PREVIOUS) && here.every((p) => text(p) === text(`${PREVIOUS}/${p}`));
}

function report(line: string): void {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
}

function block(line: string): never {
  report(`RELEASE BLOCKED: ${line}`);
  process.exit(1);
}

if (process.env.ANTHROPIC_API_KEY) {
  if (!process.env.EVAL_MCP_TOKEN) block("ANTHROPIC_API_KEY is set but EVAL_MCP_TOKEN is not, so the automated evals can't run.");
  const { status } = spawnSync(process.execPath, ["evals/run.ts"], { stdio: "inherit" });
  if (status !== 0) block("the automated evals failed (see the log).");
  report("Automated evals ran and every case passed.");
  process.exit(0);
}

report("AUTOMATED EVALS DID NOT RUN (no ANTHROPIC_API_KEY). Checking the manual record instead.");
if (!existsSync("evals/release.json")) block("evals/release.json is missing (see evals/release.example.json).");
const record = JSON.parse(readFileSync("evals/release.json", "utf8")) as ManualRecord;
const allIds = (JSON.parse(readFileSync("evals/cases.json", "utf8")) as { id: string }[]).map((c) => c.id);
const same = toolsMatchStep17();
const problems = manualProblems(record, allIds, same);
if (problems.length) block(`the manual record is not enough: ${problems.join("; ")}.`);

// The record must be for this code. The record itself, notes and tests may change after it.
const code = ["src", "widgets", "skills", "package.json", "package-lock.json", "cloudflare.config.ts"];
try {
  execFileSync("git", ["merge-base", "--is-ancestor", record.commit, "HEAD"]);
  execFileSync("git", ["diff", "--quiet", record.commit, "HEAD", "--", ...code]);
} catch {
  block(`the code changed since commit ${record.commit}, or that commit is not in this history. Run the prompts again.`);
}
report(
  `Manual results accepted (not an automated run): ${same ? GATE_CASES.length : allIds.length} prompts, ` +
    `${record.app}, ${record.date}, commit ${record.commit}.`,
);
