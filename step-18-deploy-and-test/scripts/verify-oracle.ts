// node scripts/verify-oracle.ts [--check | --register-only]
//   --check only reads the answers (no network). --register-only also registers the client, then stops.
//
// Compares the deployed server's answers with verification/oracle.md. It stops before any network call while
// an answer is empty. It reads the oracle and never writes it.
//
// Sign-in: the script prints a link and you sign in yourself in the browser, which comes back to a listener
// on 127.0.0.1. It never sees a password. The code and access token stay in memory: not saved, not printed.
// VERIFY_BASE_URL overrides the server.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";

const BASE = process.env.VERIFY_BASE_URL || "https://learn-mcp-step-18.mirealliora.workers.dev";
// A native app's loopback address (RFC 8252): plain http on 127.0.0.1, answered by this script.
const PORT = 8976;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

// ---- The oracle ----

type Entry = { name: string; cents: number };

const IDS = ["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10"];
const file = readFileSync("verification/oracle.md", "utf8");
const answers = new Map<string, string>();
for (const section of file.split(/^## /m).slice(1)) {
  const id = section.match(/^(Q\d+)\./)?.[1];
  // An answer runs from "Answer:" to the working, so a list may go one item per line.
  if (id) answers.set(id, section.match(/^Answer:([\s\S]*?)(?=^How I worked it out:|(?![\s\S]))/m)?.[1]?.replaceAll("`", "").trim() ?? "");
}
const empty = IDS.filter((id) => !answers.get(id));
if (empty.length) stop(`Stopped: no answer yet for ${empty.join(", ")} in verification/oracle.md. Fill them in, then run this again.`);

function money(text: string, id: string): number {
  const clean = text.replace(/[$,\s]|USD/g, "");
  if (!/^-?\d+(\.\d{1,2})?$/.test(clean)) stop(`Stopped: ${id} has "${text.trim()}" where an amount like 1234.56 is expected.`);
  return Math.round(Number(clean) * 100);
}

function entries(id: string): Entry[] {
  const text = answers.get(id)!;
  if (text.toLowerCase() === "none" || text === "0") return [];
  // One item per line or ";". The amount comes last. An order line may also hold its date and customer,
  // which aren't compared: the match rule is order number and total.
  return text.split(/[;\n]/).map((part) => part.trim()).filter(Boolean).map((part) => {
    const found = part.match(/^(.*?)[\s,=:|]+(\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/);
    if (!found) stop(`Stopped: ${id} has a line that can't be read: "${part}"`);
    const name = found[1]!.startsWith("SO-") ? found[1]!.split(/[,=|\s]/)[0]! : found[1]!;
    return { name: name.trim(), cents: money(found[2]!, id) };
  });
}

// Read every answer now, so a typing mistake is reported before you sign in.
const q1 = money(answers.get("Q1")!, "Q1");
const q2 = money(answers.get("Q2")!, "Q2");
const q3 = entries("Q3");
const q4 = entries("Q4");
const q5 = entries("Q5");
const q6 = answers.get("Q6")!.match(/^(\d+)(?:\s*orders?)?\s*[|,;]\s*(.+)$/);
if (!q6) stop(`Stopped: Q6 has a line that can't be read: "${answers.get("Q6")}"`);
const q6Count = Number(q6[1]);
const q6Cents = money(q6[2]!, "Q6");
const q7 = entries("Q7");
const q8 = money(answers.get("Q8")!, "Q8");
const q9 = entries("Q9");
if (answers.get("Q10")!.toLowerCase() !== "none") stop('Stopped: Q10 takes "none" (nothing may be found across companies).');

if (process.argv.includes("--check")) {
  console.log("All ten answers can be read. No sign-in and no server call.");
  process.exit(0);
}

// ---- Sign-in ----

const terminal = createInterface({ input: process.stdin, output: process.stdout });
const lines = terminal[Symbol.asyncIterator]();
async function prompt(text: string): Promise<string> {
  process.stdout.write(text);
  const { value, done } = await lines.next();
  if (done) stop("Stopped: no input. Run this in your own terminal.");
  return value.trim();
}

async function send(path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(`${BASE}${path}`, { ...init, redirect: "manual" });
  // The body of a failed sign-in step holds an error name, never a token.
  if (!response.ok) stop(`${path} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response;
}

/** Waits for the browser to come back with this sign-in's state. Other requests are ignored. */
function waitForCode(state: string): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer((request, response) => {
      const params = new URL(request.url ?? "/", REDIRECT).searchParams;
      if (params.get("state") !== state) {
        response.writeHead(404).end();
        return;
      }
      const code = params.get("code");
      response.writeHead(200, { "content-type": "text/plain", connection: "close" });
      response.end(code ? "Signed in. Go back to the terminal." : "Sign-in failed. Go back to the terminal.", () => {
        clearTimeout(timer);
        server.close();
        if (!code) stop(`Stopped: sign-in failed (${params.get("error") ?? "no code"}).`);
        resolve(code);
      });
    });
    const timer = setTimeout(() => stop("Stopped: no sign-in within 9 minutes."), 9 * 60_000);
    server.on("error", (error) => stop(`Stopped: can't listen on port ${PORT}: ${error.message}`));
    server.listen(PORT, "127.0.0.1");
  });
}

let clientId = "";
async function signIn(label: string, window: string): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const url = `${BASE}/api/auth/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid sales:read", // read only: this script can't change data
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
    resource: `${BASE}/mcp`,
  })}`;
  const returned = waitForCode(state);
  console.log(`\nSign in as your ${label} user. Open this in ${window}:\n\n${url}\n`);
  console.log('Choose the company and approve, until the page says "Signed in".');
  const code = await returned;
  const response = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  return ((await response.json()) as { access_token: string }).access_token;
}

// ---- MCP ----

type Row = Record<string, string | number | null>;

async function callTool<T>(token: string, name: string, args: Record<string, unknown>): Promise<T> {
  const response = await send("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "verify-oracle", version: "0" },
        },
      },
    }),
  });
  const text = await response.text();
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").filter((l) => l.startsWith("data:")).pop() ?? "").slice(5);
  const reply = JSON.parse(json) as { error?: { message: string }; result?: { isError?: boolean; structuredContent?: T; content?: { text?: string }[] } };
  if (!reply.result?.structuredContent || reply.result.isError) {
    stop(`Stopped: ${name} failed: ${reply.error?.message ?? reply.result?.content?.[0]?.text ?? "no structured result"}`);
  }
  return reply.result.structuredContent;
}

type Summary = { rows: Row[]; truncated: boolean; totals: { revenue: number } };
type Orders = { orders: { order_no: string; total: number }[]; nextCursor: string | null; matching: { orders: number; revenue: number } };
type Answer = { rows: Row[] };

const cents = (value: unknown) => Math.round(Number(value) * 100);
const show = (value: number) => (value / 100).toFixed(2);
const list = (items: Entry[]) => (items.length ? items.map((e) => `${e.name} = ${show(e.cents)}`).join("; ") : "none");
const toEntries = (rows: Row[], name: string, value: string): Entry[] => rows.map((r) => ({ name: String(r[name]), cents: cents(r[value]) }));

const same = (name: string) => name.trim().toLowerCase();
const known = (expected: Entry[], got: Entry) => expected.some((e) => same(e.name) === same(got.name) && e.cents === got.cents);
const unique = (items: Entry[]) => new Set(items.map((e) => same(e.name))).size === items.length;

/** The top `size` values in order; names may be any of those the oracle gives that value. */
function ranking(expected: Entry[], got: Entry[], size: number): boolean {
  return (
    got.length === Math.min(size, expected.length) &&
    unique(got) &&
    got.every((g, i) => g.cents === expected[i]!.cents && known(expected, g))
  );
}
const sameSet = (expected: Entry[], got: Entry[]) => got.length === expected.length && unique(got) && got.every((g) => known(expected, g));

let mismatches = 0;
function report(id: string, pass: boolean, expected: string, got: string): void {
  if (!pass) mismatches++;
  console.log(`${id}: ${pass ? "match" : `MISMATCH\n    oracle: ${expected}\n    server: ${got}`}`);
}

async function allOrders(token: string, args: Record<string, unknown>) {
  let page = await callTool<Orders>(token, "list_orders", { ...args, limit: 50 });
  const orders = [...page.orders];
  while (page.nextCursor) {
    page = await callTool<Orders>(token, "list_orders", { ...args, limit: 50, cursor: page.nextCursor });
    orders.push(...page.orders);
  }
  return { count: page.matching.orders, cents: cents(page.matching.revenue), orders: orders.map((o) => ({ name: o.order_no, cents: cents(o.total) })) };
}

// ---- The run ----

const registered = await send("/api/auth/oauth2/register", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "verify-oracle", application_type: "native", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
});
clientId = ((await registered.json()) as { client_id: string }).client_id;
if (process.argv.includes("--register-only")) {
  console.log(`Registration worked (${registered.status}). No sign-in was started.`);
  process.exit(0);
}

async function connect(label: string, window: string): Promise<{ token: string; company: string }> {
  const token = await signIn(label, window);
  const { companies } = await callTool<{ companies: { name: string; current: boolean }[] }>(token, "list_my_companies", {});
  const company = companies.find((c) => c.current)?.name ?? "unknown";
  if ((await prompt(`Connected to "${company}". Is that your ${label} company? (y/n) `)).toLowerCase() !== "y") {
    stop("Stopped: sign in again and choose the right company.");
  }
  return { token, company };
}

const first = await connect("first", "your normal browser window");
const second = await connect("second", "a PRIVATE window (so the first sign-in isn't reused)");
terminal.close();
if (first.company === second.company) stop("Stopped: both sign-ins are the same company.");

const year = { from: "2025-01-01", to: "2025-12-31" };
const march = await callTool<Summary>(first.token, "get_sales_summary", { group_by: "month", from: "2025-03-01", to: "2025-03-31" });
const months = await callTool<Summary>(first.token, "get_sales_summary", { group_by: "month", ...year });
const customers = await callTool<Summary>(first.token, "get_sales_summary", { group_by: "customer", ...year, limit: 5 });
console.log("");

const marchCents = cents(march.totals.revenue);
report("Q1", marchCents === q1, show(q1), show(marchCents));
const yearCents = cents(months.totals.revenue);
report("Q2", yearCents === q2, show(q2), show(yearCents));
const monthly = toEntries(months.rows, "month", "revenue");
const best = Math.max(0, ...monthly.map((m) => m.cents));
const bestMonths = monthly.filter((m) => m.cents === best);
report("Q3", sameSet(q3, bestMonths), list(q3), list(bestMonths));
const top = toEntries(customers.rows, "customer", "revenue");
report("Q4", ranking(q4, top, 5), list(q4), list(top));

const edge = await allOrders(first.token, { from: "2025-03-29", to: "2025-03-30" });
report("Q5", sameSet(q5, edge.orders), list(q5), list(edge.orders));
const noor = await allOrders(first.token, { customer: "al-noor", ...year });
report("Q6", noor.count === q6Count && noor.cents === q6Cents, `${q6Count} | ${show(q6Cents)}`, `${noor.count} | ${show(noor.cents)}`);
const before = await allOrders(first.token, { from: "2024-12-01", to: "2024-12-31" });
report("Q7", sameSet(q7, before.orders) && before.count === q7.length && (q7.length > 0 || before.cents === 0), list(q7), `${before.count} orders: ${list(before.orders)}`);

const average = await callTool<Answer>(first.token, "answer_business_question", { question: "average_order_value", year: 2025 });
const averageCents = cents(average.rows[0]?.average_order_value);
report("Q8", averageCents === q8, show(q8), show(averageCents));
const largest = await callTool<Answer>(first.token, "answer_business_question", { question: "largest_orders", year: 2025, limit: 3 });
const biggest = toEntries(largest.rows, "order_no", "total");
report("Q9", ranking(q9, biggest, 3), list(q9), list(biggest));

const metro = { customer: "Metro DIY", from: "2026-12-28", to: "2026-12-28" };
const leaked = await allOrders(first.token, metro);
report("Q10", leaked.count === 0 && leaked.cents === 0 && leaked.orders.length === 0, "none", `${leaked.count} orders: ${list(leaked.orders)}`);
const control = await allOrders(second.token, metro);
report("Q10 control (second company finds it)", control.count > 0, "at least one order", "none, so Q10 proves nothing");

const caught = marchCents !== -100;
console.log(`Wrong on purpose (Q1 against -1.00): ${caught ? "mismatch caught, as it should be" : "NOT caught: the comparison is broken"}`);
if (!caught) mismatches++;

console.log(`\n${mismatches === 0 ? "All cases match." : `${mismatches} mismatch(es). Nothing was changed; decide whether the oracle or the code is wrong.`}`);
process.exit(mismatches === 0 ? 0 : 1);
