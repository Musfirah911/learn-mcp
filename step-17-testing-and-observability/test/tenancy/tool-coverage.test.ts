import { describe, expect, it } from "vitest";

// A guard: every tool the server registers must have a cross-company test, one where one company tries to
// reach, or could be handed, another company's data. A new tool fails here until someone writes that test
// and lists it below. It reads source as text, so it needs no database and is part of `npm run test:fast`.
//
// What it can't check: that the listed test really is a good attack. That is for the person who reviews it.

const CROSS = "tenancy/cross-tenant.test.ts";
const SECURITY = "security-tenancy.test.ts";
const MORE = "tenancy/cross-tenant-more.test.ts";

/** Tool name → the test file (under test/) and a piece of the title of the test in it that covers the tool. */
const COVERAGE: Record<string, { file: string; title: string }> = {
  list_company_members: { file: CROSS, title: "$name $args shows nothing of B's" },
  list_my_companies: { file: CROSS, title: "$name $args shows nothing of B's" },
  describe_schema: { file: CROSS, title: "$name $args shows nothing of B's" },
  answer_business_question: { file: CROSS, title: "$name $args shows nothing of B's" },
  compare_designs: { file: CROSS, title: "$name $args shows nothing of B's" },
  list_orders: { file: CROSS, title: "$name $args shows nothing of B's" },
  get_sales_summary: { file: CROSS, title: "$name $args shows nothing of B's" },
  get_company_settings: { file: CROSS, title: "$name $args shows nothing of B's" },
  list_recent_events: { file: CROSS, title: "$name $args shows nothing of B's" },
  create_order: { file: CROSS, title: "create_order can't order B's customer or product" },
  update_company_settings: { file: CROSS, title: "update_company_settings changes only A's settings" },
  remove_member: { file: CROSS, title: "remove_member can't remove B's admin" },
  invite_member: { file: CROSS, title: "invite_member can only invite into A" },
  get_report_status: { file: SECURITY, title: "%s: Alice's report ID is 'not found' to Bob" },
  approve_report: { file: SECURITY, title: "%s: Alice's report ID is 'not found' to Bob" },
  cancel_sales_report: { file: SECURITY, title: "%s: Alice's report ID is 'not found' to Bob" },
  get_import_status: { file: SECURITY, title: "get_import_status: Alice's import ID is 'not found' to Bob" },
  add_to_draft: { file: SECURITY, title: "a draft is the user's own" },
  view_draft: { file: SECURITY, title: "a draft is the user's own" },
  clear_draft: { file: SECURITY, title: "a draft is the user's own" },
  submit_draft: { file: MORE, title: "submit_draft can't turn a draft naming B's customer into an order" },
  generate_sales_report: { file: MORE, title: "generate_sales_report gives B nothing of A's sales" },
  start_sales_report: { file: "reports.test.ts", title: "gives B no orders to report on" },
  update_company_playbook: { file: "playbook.test.ts", title: "skills/list shows each company only its own playbook" },
  open_order_form: { file: "widgets.test.ts", title: "opens the form with only the caller's company's customers and products" },
  search_sales_policy: { file: "search/search-tools.test.ts", title: "never returns another company's passage" },
  find_products: { file: "search/search-tools.test.ts", title: "finds the company's own product by meaning and never the other company's" },
  add_policy_document: { file: "search/add-policy-document.test.ts", title: "changes only the caller's company" },
  bulk_import_orders: { file: "imports.test.ts", title: "keeps one company's import out of another company's sight" },
};

const sources = import.meta.glob("../../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const tests = import.meta.glob(["../**/*.test.ts", "!./tool-coverage.test.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
/** The test files by their path under test/. Vite gives this folder's own files as "./x" and the rest as "../x". */
const testFiles = Object.fromEntries(
  Object.entries(tests).map(([path, text]) => [path.startsWith("./") ? `tenancy/${path.slice(2)}` : path.slice(3), text]),
);

// src/tenant/tool.ts is the wrapper every registration goes through, so it names no tool itself.
const registering = Object.entries(sources).filter(([path]) => !path.endsWith("/tenant/tool.ts"));
const count = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].length;

const registered = registering.flatMap(([, source]) =>
  [...source.matchAll(/\bregisterTenantTool\(\s*server,\s*"([a-z0-9_]+)"/g)].map((m) => m[1]!),
);

/** What is wrong with a list of tools against a coverage table: empty when nothing is. */
function problems(tools: string[], coverage: typeof COVERAGE, files: Record<string, string>): string[] {
  const found: string[] = [];
  for (const tool of tools) {
    const entry = coverage[tool];
    if (!entry) {
      found.push(`${tool}: no cross-company test is listed`);
      continue;
    }
    const text = files[entry.file];
    if (text === undefined) found.push(`${tool}: test/${entry.file} doesn't exist`);
    else if (!text.includes(entry.title)) found.push(`${tool}: test/${entry.file} has no test titled "${entry.title}"`);
    else if (!text.includes(tool)) found.push(`${tool}: test/${entry.file} never names the tool`);
  }
  for (const tool of Object.keys(coverage)) {
    if (!tools.includes(tool)) found.push(`${tool}: listed here, but the server doesn't register it`);
  }
  return found;
}

describe("every tool has a cross-company test", () => {
  it("can read the name of every registration", () => {
    let calls = 0;
    for (const [path, source] of registering) {
      calls += count(source, /\bregisterTenantTool\(/g);
      // A tool registered around the wrapper would be invisible to this guard.
      expect(count(source, /\.registerTool\b|\bregisterAppTool\(/g), path).toBe(0);
    }
    expect(registered.length).toBeGreaterThan(25);
    expect(registered).toHaveLength(calls);
    expect(new Set(registered).size).toBe(registered.length);
  });

  it("lists a test that exists for every registered tool, and nothing else", () => {
    expect(problems(registered, COVERAGE, testFiles)).toEqual([]);
  });

  it("has no skipped or unfinished test in a file it relies on", () => {
    for (const { file } of Object.values(COVERAGE)) {
      expect(testFiles[file], file).not.toMatch(/\b(it|test|describe)(\.\w+)*\.(skip|skipIf|runIf|todo|only)\b/);
    }
  });

  it("really fails for a new tool, a missing title and a stale entry", () => {
    const files = { "a.test.ts": 'it("B sees nothing", ...) old_tool' };
    const table = { old_tool: { file: "a.test.ts", title: "B sees nothing" } };
    expect(problems(["old_tool"], table, files)).toEqual([]);
    expect(problems(["old_tool", "new_tool"], table, files)).toEqual(["new_tool: no cross-company test is listed"]);
    expect(problems(["old_tool"], { old_tool: { file: "a.test.ts", title: "gone" } }, files)).toHaveLength(1);
    expect(problems([], table, files)).toHaveLength(1);
  });
});
