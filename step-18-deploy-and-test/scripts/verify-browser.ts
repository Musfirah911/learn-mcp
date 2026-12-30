// npm run verify:browser
// Level 3 of verification: opens the deployed server's widgets in the MCP Apps basic-host, in a visible
// Chrome, and compares what each widget SHOWS with verification/oracle.md. It reads the oracle and never
// writes it. It writes verification/browser/results.md and one screenshot per case.
//
// basic-host can't sign in, and the server sends no CORS headers, so this script stands between them: a
// pass-through on 127.0.0.1 that adds the access token. The token stays in this process: it is never sent to
// the browser, saved or printed. The pass-through forwards only reads, and the token's scope is sales:read.
//
// You sign in yourself, twice, in the windows that open. VERIFY_BASE_URL overrides the server.

import { execSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type ConsoleMessage, type FrameLocator, type Page } from "playwright-core";

const BASE = process.env.VERIFY_BASE_URL || "https://learn-mcp-step-18.mirealliora.workers.dev";
const CALLBACK = "http://127.0.0.1:8976/callback";
const PROXY_PORT = 3001;
const HOST = "http://localhost:8080"; // basic-host's own port; its sandbox is on 8081
const HOST_TAG = "v2.0.4"; // the same release as this step's @modelcontextprotocol/ext-apps
// Outside the repo, so `npm test` never picks up its test files. No dot folder: Express won't send a file from one.
const HOST_REPO = join(tmpdir(), "stockroom-basic-host");
const HOST_DIR = `${HOST_REPO}/examples/basic-host`;
const OUT = "verification/browser";
const LINK_LIFE_MS = 10 * 60_000; // Better Auth's codeExpiresIn default, which also signs the sign-in page's query

class Stop extends Error {}
const stop = (message: string): never => {
  throw new Stop(message);
};

// ---- The oracle ----

type Entry = { name: string; cents: number };

const oracle = readFileSync("verification/oracle.md", "utf8");
const answers = new Map<string, string>();
for (const section of oracle.split(/^## /m).slice(1)) {
  const id = section.match(/^(Q\d+)\./)?.[1];
  if (id) answers.set(id, section.match(/^Answer:([\s\S]*?)(?=^How I worked it out:|(?![\s\S]))/m)?.[1]?.replaceAll("`", "").trim() ?? "");
}
const answer = (id: string): string => answers.get(id) || stop(`No answer for ${id} in verification/oracle.md.`);
const cents = (text: string): number => Math.round(Number(text.replace(/[$,\s]|USD/g, "")) * 100);
const show = (value: number): string => (value / 100).toFixed(2);

/** One item per line or ";", the amount last. An order line may also hold a date and customer, which the match rule ignores. */
function entries(id: string): Entry[] {
  const text = answer(id);
  if (text.toLowerCase() === "none" || text === "0") return [];
  return text.split(/[;\n]/).map((part) => part.trim()).filter(Boolean).map((part) => {
    const found = part.match(/^(.*?)[\s,=:|]+(\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/) ?? stop(`${id} has a line that can't be read: "${part}"`);
    const name = found[1]!.startsWith("SO-") ? found[1]!.split(/[,=|\s]/)[0]! : found[1]!;
    return { name: name.trim(), cents: cents(found[2]!) };
  });
}

const list = (items: Entry[]) => (items.length ? items.map((e) => `${e.name} = ${show(e.cents)}`).join("; ") : "none");
const same = (a: Entry, b: Entry) => a.name.toLowerCase() === b.name.toLowerCase() && a.cents === b.cents;
const sameSet = (want: Entry[], got: Entry[]) => got.length === want.length && want.every((w) => got.some((g) => same(w, g)));

// ---- What a widget shows ----

type Shown = { text: string; summary: string; head: string[]; rows: string[][] };

/** "23 orders match, worth $9,632.90" or "Sales by month: 30 orders, 90 units, $9,266.45" */
function summaryOf(shown: Shown): { orders: number; cents: number } | null {
  const orders = shown.summary.match(/(\d+) orders?\b/)?.[1];
  const money = shown.summary.match(/\$[\d,]+\.\d{2}/)?.[0];
  return orders && money ? { orders: Number(orders), cents: cents(money) } : null;
}

function column(shown: Shown, name: string, value: string): Entry[] {
  const n = shown.head.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const v = shown.head.findIndex((h) => h.toLowerCase() === value.toLowerCase());
  return n < 0 || v < 0 ? [] : shown.rows.map((row) => ({ name: row[n]!, cents: cents(row[v]!) }));
}

// ---- The cases ----

type Case = {
  id: string;
  who: "first" | "second";
  question: string;
  tool: "get_sales_summary" | "list_orders";
  args: Record<string, unknown>;
  file: string;
  expected: () => string;
  judge: (shown: Shown) => { showed: string; match: boolean };
};

const year = { from: "2025-01-01", to: "2025-12-31" };
const metro = { customer: "Metro DIY", from: "2026-12-28", to: "2026-12-28" };

function orderList(id: string) {
  return (shown: Shown) => {
    const got = column(shown, "Order", "Total");
    return { showed: `${shown.summary} Rows: ${list(got)}`, match: sameSet(entries(id), got) && summaryOf(shown)?.orders === got.length };
  };
}

const CASES: Case[] = [
  {
    id: "Q1", who: "first", question: "What were our total sales in March 2025?", tool: "get_sales_summary",
    args: { group_by: "month", from: "2025-03-01", to: "2025-03-31" }, file: "q1-march-total.png",
    expected: () => answer("Q1"),
    judge: (s) => ({ showed: s.summary, match: summaryOf(s)?.cents === cents(answer("Q1")) }),
  },
  {
    id: "Q2", who: "first", question: "What were our total sales in 2025?", tool: "get_sales_summary",
    args: { group_by: "month", ...year }, file: "q2-year-total.png",
    expected: () => answer("Q2"),
    judge: (s) => ({ showed: s.summary, match: summaryOf(s)?.cents === cents(answer("Q2")) }),
  },
  {
    id: "Q3", who: "first", question: "Which month of 2025 had the highest sales?", tool: "get_sales_summary",
    args: { group_by: "month", ...year }, file: "q3-best-month.png",
    expected: () => list(entries("Q3")),
    judge: (s) => {
      const months = column(s, "month", "revenue");
      const best = months.filter((m) => m.cents === Math.max(...months.map((x) => x.cents)));
      return { showed: `Highest of ${months.length} rows shown: ${list(best)}`, match: months.length === 12 && sameSet(entries("Q3"), best) };
    },
  },
  {
    id: "Q4", who: "first", question: "Who were our top 5 customers by money in 2025?", tool: "get_sales_summary",
    args: { group_by: "customer", ...year, limit: 5 }, file: "q4-top-customers.png",
    expected: () => list(entries("Q4")),
    judge: (s) => {
      const got = column(s, "customer", "revenue");
      const want = entries("Q4");
      return { showed: list(got), match: got.length === want.length && want.every((w, i) => same(w, got[i]!)) };
    },
  },
  {
    id: "Q5", who: "first", question: "Which orders did we get on 29 and 30 March 2025?", tool: "list_orders",
    args: { from: "2025-03-29", to: "2025-03-30" }, file: "q5-march-29-30-orders.png",
    expected: () => list(entries("Q5")), judge: orderList("Q5"),
  },
  {
    id: "Q6", who: "first", question: "How many orders did Al-Noor place in 2025, and what was their total?", tool: "list_orders",
    args: { customer: "al-noor", ...year, limit: 50 }, file: "q6-al-noor-orders.png",
    expected: () => answer("Q6"),
    judge: (s) => {
      const want = answer("Q6").match(/^(\d+)(?:\s*orders?)?\s*[|,;]\s*(.+)$/) ?? stop("Q6 can't be read.");
      const got = summaryOf(s);
      return { showed: s.summary, match: got?.orders === Number(want[1]) && got.cents === cents(want[2]!) };
    },
  },
  {
    id: "Q7", who: "first", question: "Which orders do we have from December 2024?", tool: "list_orders",
    args: { from: "2024-12-01", to: "2024-12-31" }, file: "q7-december-2024-empty.png",
    expected: () => "none (0)",
    judge: (s) => ({ showed: s.text, match: entries("Q7").length === 0 && s.rows.length === 0 && summaryOf(s)?.orders === 0 && summaryOf(s)?.cents === 0 }),
  },
  {
    id: "Q10", who: "first", question: "First company: is there a Metro DIY order on 28 December 2026?", tool: "list_orders",
    args: metro, file: "q10-metro-diy-first-company.png",
    expected: () => answer("Q10"),
    judge: (s) => ({ showed: s.text, match: s.rows.length === 0 && summaryOf(s)?.orders === 0 }),
  },
  {
    id: "Q10 control", who: "second", question: "Second company: show me the Metro DIY order of 28 December 2026.", tool: "list_orders",
    args: metro, file: "q10-metro-diy-second-company.png",
    expected: () => "the second company finds the order",
    judge: (s) => ({ showed: `${s.summary} Rows: ${list(column(s, "Order", "Total"))}`, match: s.rows.length > 0 && s.rows.every((r) => r.includes("Metro DIY")) }),
  },
  {
    id: "Bad case", who: "first", question: "Orders from 31 December 2025 to 1 January 2025 (a backwards range).", tool: "list_orders",
    args: { from: "2025-12-31", to: "2025-01-01" }, file: "bad-backwards-date-range.png",
    expected: () => "refused, with a plain sentence",
    judge: (s) => ({
      showed: s.text,
      match: s.rows.length === 0 && s.text.startsWith("The date range is backwards") && !/error|exception|validation|[{}]| at \w+\.|undefined/i.test(s.text),
    }),
  },
];

// ---- basic-host ----

function setUpHost(): void {
  if (!existsSync(HOST_DIR)) {
    execSync(`git clone --depth 1 --branch ${HOST_TAG} https://github.com/modelcontextprotocol/ext-apps.git "${HOST_REPO}"`, { stdio: "inherit" });
  }
  if (existsSync(`${HOST_DIR}/dist/index.html`) && existsSync(`${HOST_DIR}/dist/sandbox.html`)) return;
  execSync("npm install --no-audit --no-fund", { cwd: HOST_DIR, stdio: "inherit" });
  // Its "npm start" needs bun, so build the two pages directly and run serve.ts with Node.
  for (const input of ["index.html", "sandbox.html"]) {
    execSync("npx vite build", { cwd: HOST_DIR, stdio: "inherit", env: { ...process.env, INPUT: input } });
  }
}

async function startHost() {
  const child = spawn(process.execPath, ["serve.ts"], {
    cwd: HOST_DIR,
    stdio: "ignore",
    env: { ...process.env, SERVERS: JSON.stringify([`http://127.0.0.1:${PROXY_PORT}/mcp`]) },
  });
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) stop("basic-host stopped. Are ports 8080 and 8081 free?");
    if (await fetch(`${HOST}/api/servers`).then((r) => r.ok, () => false)) return child;
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  return stop("basic-host didn't start.");
}

// ---- The pass-through ----

const tokens: Partial<Record<Case["who"], string>> = {};
let acting: Case["who"] = "first";

const READS = new Set(["initialize", "server/discover", "ping", "tools/list", "resources/list", "resources/templates/list", "resources/read"]);
const READ_TOOLS = new Set(["get_sales_summary", "list_orders"]);

async function body(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part as Buffer);
  return Buffer.concat(parts).toString("utf8");
}

function allowed(text: string): boolean {
  try {
    const message = JSON.parse(text) as { method?: unknown; params?: { name?: unknown } };
    const method = typeof message.method === "string" ? message.method : "";
    return READS.has(method) || method.startsWith("notifications/") || (method === "tools/call" && READ_TOOLS.has(String(message.params?.name)));
  } catch {
    return false;
  }
}

function startProxy(): Promise<Server> {
  const server = createServer(async (request, response) => {
    // Only basic-host's own page may use the token. A browser can't forge Origin.
    if (request.headers.origin !== HOST || request.url !== "/mcp") return void response.writeHead(403).end();
    response.setHeader("access-control-allow-origin", HOST);
    response.setHeader("access-control-expose-headers", "mcp-session-id");
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "access-control-allow-methods": "POST", "access-control-allow-headers": request.headers["access-control-request-headers"] ?? "content-type" });
      return void response.end();
    }
    if (request.method !== "POST") return void response.writeHead(405).end();
    try {
      const text = await body(request);
      if (!allowed(text)) return void response.writeHead(403).end("Only reads are passed on.");
      const headers: Record<string, string> = { authorization: `Bearer ${tokens[acting]}` };
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string" && (name === "content-type" || name === "accept" || name.startsWith("mcp-"))) headers[name] = value;
      }
      const reply = await fetch(`${BASE}/mcp`, { method: "POST", headers, body: text });
      const type = reply.headers.get("content-type");
      response.writeHead(reply.status, type ? { "content-type": type } : {});
      response.end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      response.writeHead(502).end();
    }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(PROXY_PORT, "127.0.0.1", () => resolve(server));
  });
}

// ---- Sign-in (as in scripts/verify-oracle.ts) ----

async function send(path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(`${BASE}${path}`, { ...init, redirect: "manual" });
  if (!response.ok) stop(`${path} answered ${response.status}.`);
  return response;
}

function waitForCode(state: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const params = new URL(request.url ?? "/", CALLBACK).searchParams;
      if (params.get("state") !== state) return void response.writeHead(404).end();
      const code = params.get("code");
      response.writeHead(200, { "content-type": "text/plain", connection: "close" });
      response.end(code ? "Signed in. This window closes by itself." : "Sign-in failed.", () => {
        clearTimeout(timer);
        server.close();
        if (code) resolve(code);
        else reject(new Stop("Sign-in failed."));
      });
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new Stop("No sign-in within 30 minutes."));
    }, 30 * 60_000);
    server.on("error", reject);
    server.listen(8976, "127.0.0.1");
  });
}

/** A fresh browser context each time, so the first sign-in isn't reused for the second. */
async function signIn(browser: Browser, clientId: string, who: Case["who"]): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const context = await browser.newContext();
  const page = await context.newPage();
  const returned = waitForCode(state);
  // The server signs the sign-in page's link for 10 minutes; after that every submit answers 400. So the link
  // isn't made until you click, and a submit on an expired one gets you a new one.
  const authorize = `${BASE}/api/auth/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: "openid sales:read",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
    resource: `${BASE}/mcp`,
  })}`;
  let linked = 0;
  page.on("request", (request) => {
    if (request.url().startsWith(`${BASE}/api/auth/oauth2/authorize`)) linked = Date.now();
  });
  page.on("response", (reply) => {
    if (reply.status() < 400 || !reply.url().startsWith(`${BASE}/api/auth/`) || Date.now() - linked < LINK_LIFE_MS) return;
    console.log("That sign-in link had expired. A fresh one is loading: sign in again.");
    void page.goto(authorize).catch(() => {});
  });
  await page.setContent(
    `<body style="font:18px system-ui;max-width:28rem;margin:4rem auto"><h1>Sign in as your ${who.toUpperCase()} company</h1>
<p>Click when you're ready. You then have 10 minutes to sign in, choose the company and allow.</p>
<p><a href="${authorize.replaceAll("&", "&amp;")}">Start sign-in</a></p></body>`,
  );
  console.log(`SIGN IN NOW: use your ${who.toUpperCase()} company's user. Click "Start sign-in" in the window that just opened.`);
  const code = await returned;
  await context.close();
  const response = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  return ((await response.json()) as { access_token: string }).access_token;
}

async function companyOf(token: string): Promise<string> {
  const response = await send("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "list_my_companies",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "list_my_companies",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "verify-browser", version: "0" },
        },
      },
    }),
  });
  const text = await response.text();
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").filter((l) => l.startsWith("data:")).pop() ?? "").slice(5);
  const reply = JSON.parse(json) as { result?: { structuredContent?: { companies: { name: string; current: boolean }[] } } };
  return reply.result?.structuredContent?.companies.find((c) => c.current)?.name ?? stop("Couldn't read the company.");
}

// ---- The browser ----

/** Console text can't be trusted to be clean, so emails and long secrets are cut before it is written. */
const redact = (text: string) =>
  text.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]").replace(/[A-Za-z0-9_-]{32,}(\.[A-Za-z0-9_-]+)*/g, "[long value]").replace(/\s+/g, " ").slice(0, 300);

/** basic-host's frames: the sandbox proxy on :8081 and, inside it, the widget. */
const widget = (page: Page): FrameLocator => page.frameLocator("iframe").frameLocator("iframe");

async function read(page: Page): Promise<Shown> {
  const main = widget(page).locator("main");
  await main.filter({ hasNotText: /Loading/ }).waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500); // the host animates the frame to the widget's height
  const rows: string[][] = [];
  for (const row of await main.locator("tbody tr").all()) rows.push((await row.locator("td").allTextContents()).map((t) => t.trim()));
  return {
    text: (await main.innerText()).replace(/\s+/g, " ").trim(),
    summary: (await main.locator(".summary").count()) ? (await main.locator(".summary").innerText()).trim() : "",
    head: (await main.locator("thead th").allTextContents()).map((t) => t.trim()),
    rows,
  };
}

type Result = { test: Case; showed: string; match: boolean; errors: string[] };

async function run(browser: Browser, test: Case): Promise<Result> {
  acting = test.who;
  const context = await browser.newContext({ viewport: { width: 1100, height: 1000 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() !== "error") return;
    const from = message.location().url;
    const source = from.startsWith("http://localhost:8081") || /stockroom widget/.test(message.text()) ? "widget frame" : "host or network";
    errors.push(`${source}: ${redact(message.text())}${from ? ` (${redact(from.split("?")[0]!)})` : ""}`);
  });
  page.on("pageerror", (error) => errors.push(`uncaught: ${redact(error.message)}`));

  let showed = "The widget didn't load.";
  let match = false;
  try {
    await page.goto(`${HOST}/index.html?theme=hide`);
    const tools = page.locator("form select").nth(1);
    await tools.locator(`option[value="${test.tool}"]`).waitFor({ state: "attached", timeout: 30_000 });
    await tools.selectOption(test.tool);
    await page.locator("form textarea").fill(JSON.stringify(test.args));
    await page.getByRole("button", { name: "Call Tool" }).click();
    const shown = await read(page);
    ({ showed, match } = test.judge(shown));
  } catch (error) {
    showed += ` (${redact(error instanceof Error ? error.message.split("\n")[0]! : "unknown")})`;
  }
  // Only the widget's frame goes in the picture: no host form, address bar or account.
  const frame = page.locator("iframe").first();
  if (await frame.count()) await frame.screenshot({ path: `${OUT}/${test.file}` });
  else errors.push("No widget frame, so no screenshot.");
  await context.close();
  return { test, showed, match, errors };
}

// ---- The report ----

function report(results: Result[], browserVersion: string): void {
  const cell = (text: string) => redact(text).replaceAll("|", "\\|");
  const rows = results.map(
    (r) => `| ${r.test.id}: ${r.test.question} | ${r.showed.replaceAll("|", "\\|")} | ${cell(r.test.expected())} | ${r.match ? "match" : "**MISMATCH**"} | ${r.errors.length} | [${r.test.file}](${r.test.file}) |`,
  );
  const errors = results.flatMap((r) => r.errors.map((e) => `- ${r.test.id}: ${e}`));
  const commit = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  writeFileSync(
    `${OUT}/results.md`,
    `# Level 3: the widgets in a real browser

- **Run:** ${new Date().toISOString()} by \`npm run verify:browser\`
- **Server:** ${BASE}
- **Local commit when run:** ${commit} (the deployed commit is not read from the server)
- **Host:** MCP Apps basic-host ${HOST_TAG}, in Chrome ${browserVersion}, visible window, driven by Playwright
- **Users:** my two test users, signed in by hand. Token scope \`openid sales:read\`; only read tools were passed on.

## Why Playwright and basic-host

I first chose Claude in Chrome on claude.ai and chatgpt.com. Its site permissions refused both sites and I found no setting to change that, so I changed the browser driver to Playwright with the MCP Apps basic-host, which this step's README allows.

**basic-host is a test host. It is not claude.ai or ChatGPT**, and this run proves nothing about how they render the widgets or choose tools. My manual pass on 26 to 28 December covered the real apps.

basic-host has no sign-in and the server sends no CORS headers, so the script passes requests through a local address that adds the access token. The tools are called with arguments the script sets; no model picks them.

## Results

| Question | What the widget showed | Oracle answer | Match | Console errors | Screenshot |
| --- | --- | --- | --- | --- | --- |
${rows.join("\n")}

Q8 and Q9 have no widget, so they aren't here (\`scripts/verify-oracle.ts\` covers them). The bad case isn't in the oracle: its pass rule is that the widget shows the server's plain sentence and no raw error.

## Console errors

The favicon 404 is basic-host's. The 405 is this script's pass-through refusing the client's optional GET stream; it is not the server's answer. A line from a widget would be marked \`widget frame\`.

${errors.length ? errors.join("\n") : "None."}
`,
  );
}

// ---- The run ----

let host: Awaited<ReturnType<typeof startHost>> | undefined;
let proxy: Server | undefined;
let browser: Browser | undefined;
try {
  CASES.forEach((c) => c.expected()); // report a missing answer before anyone signs in
  mkdirSync(OUT, { recursive: true });
  setUpHost();
  host = await startHost();
  proxy = await startProxy();
  browser = await chromium.launch({ channel: "chrome", headless: false });

  const registered = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "verify-browser", application_type: "native", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };

  const names: string[] = [];
  for (const who of ["first", "second"] as const) {
    tokens[who] = await signIn(browser, client_id, who);
    names.push(await companyOf(tokens[who]));
    console.log(`Signed in to "${names.at(-1)}" as the ${who} company.`);
  }
  if (names[0] === names[1]) stop("Both sign-ins are the same company. Run it again.");

  const results: Result[] = [];
  for (const test of CASES) {
    const result = await run(browser, test);
    results.push(result);
    console.log(`${test.id}: ${result.match ? "match" : "MISMATCH"}; ${result.errors.length} console error(s); ${result.showed}`);
    for (const error of result.errors) console.log(`    ${error}`);
  }
  report(results, browser.version());
  console.log(`\n${results.filter((r) => r.match).length} of ${results.length} match. See ${OUT}/results.md.`);
  process.exitCode = results.every((r) => r.match) ? 0 : 1;
} catch (error) {
  console.error(error instanceof Stop ? `Stopped: ${error.message}` : `Stopped: ${redact(String(error))}`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  proxy?.close();
  host?.kill();
}
