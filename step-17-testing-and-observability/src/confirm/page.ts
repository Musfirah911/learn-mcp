import { createAuth } from "../auth/auth";
import { htmlPage } from "../auth/pages";
import { errorCode } from "../db/client";
import { readTextWithin } from "../limits";
import { safeConsole } from "../observability";
import type { Approval } from "../state/user-state";
import { userStateFor } from "../state/stub";
import { currentRole } from "../tenant/resolve";
import { logDecision } from "../tenant/tool";
import { ADMIN_ONLY_MESSAGE } from "../tools/errors";
import { stripHidden } from "../tools/validation";
import * as z from "zod";
import { DECLINED, EXPIRED } from "./messages";

/**
 * The approval page: where a person says yes or no when their AI app can't show a form (SECURITY.md R1).
 *
 * The app gets a link here, and the link is worth nothing on its own. What proves the answer came from the person is
 * their own browser session: an AI app holds an access token for /mcp and never this cookie. So a model can read
 * the link, repeat it or open it, and still can't approve.
 *
 *   - Only a POST decides, and only from this page: another site's form is refused by its Origin.
 *   - The request is looked up in the signed-in person's own storage, in the companies they belong to now. The link
 *     names no company, and a request that belongs to someone else looks like one that doesn't exist.
 *   - Role is read again at the click, so an admin who was demoted can't approve an admin's action.
 *   - The page only records the answer. The tool runs when the app repeats the exact call (src/confirm/gate.ts).
 *
 * Unlike the sign-in pages, this one writes names and text from requests into its HTML, so every such value goes
 * through escapeHtml.
 */

export const APPROVE_PATH = "/approve";
/** An ID and a word: a few dozen bytes. */
const MAX_FORM_BYTES = 1000;

const RequestId = z.uuid();
const Decision = z.enum(["approve", "decline"]);

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ENTITIES[char]!);
/** Someone else's text, safe to show: hidden and direction-changing characters removed, then escaped. */
const shown = (value: string): string => escapeHtml(value.split("\n").map(stripHidden).join("\n"));

type Person = { id: string; email: string };
type Found = { orgId: string; company: string; approval: Approval };

const NOT_OPEN =
  "This request isn't open. It may have been used already, or have expired, or it was made for a different account. Nothing was changed by opening this page.";

/** One message, and who is signed in, so someone in the wrong account can see it and switch. */
function message(status: number, title: string, text: string, person?: Person): Response {
  const who = person
    ? `<p class="muted">Signed in as ${shown(person.email)}. <button type="button" id="sign-out">Sign out</button></p>`
    : "";
  return page(status, title, `<p>${escapeHtml(text)}</p>${who}`, person ? SIGN_OUT : "");
}

const page = (status: number, title: string, html: string, script = "") =>
  // same-origin, not no-referrer: a browser sends "Origin: null" with a form from a no-referrer page, and the
  // check below would then refuse the person's own click. Other sites still learn nothing about the link.
  htmlPage({ title, html, script, status, referrerPolicy: "same-origin" });

const API = `
async function api(path, body) {
  const response = await fetch("/api/auth" + path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(plainError(response.status, data));
  return data;
}`;

const SIGN_OUT = `${API}
document.getElementById("sign-out").addEventListener("click", async () => {
  await api("/sign-out", {}).catch(() => {});
  location.reload();
});`;

/** Nothing about the request is shown until the person has signed in. */
const signIn = (status: number) =>
  page(
    status,
    "Sign in to answer",
    `
<p class="muted">Your AI app is waiting for your answer. Sign in with the account you use for Stockroom to see what it wants to do.</p>
<form id="form">
  <label>Email <input id="email" type="email" required autocomplete="email"></label>
  <label>Password <input id="password" type="password" required autocomplete="current-password"></label>
  <button type="submit">Sign in</button>
</form>
<h2>Or sign in with your company</h2>
<form id="sso-form">
  <label>Work email <input id="sso-email" type="email" required autocomplete="email"></label>
  <button type="submit">Continue with company sign-in</button>
</form>`,
    `${API}
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/sign-in/email", { email: document.getElementById("email").value, password: document.getElementById("password").value });
    location.reload();
  } catch (e) { showError(e.message); }
});
document.getElementById("sso-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const here = location.pathname + location.search;
  try {
    const data = await api("/sign-in/sso", { email: document.getElementById("sso-email").value, providerType: "oidc", callbackURL: here, errorCallbackURL: here });
    if (data && data.url) location.href = data.url;
  } catch (e) { showError("Your company doesn't sign in to Stockroom this way. Use your email and password above."); }
});`,
  );

/** The request, if this person was asked it, in a company they belong to now. */
async function find(env: Env, userId: string, id: string): Promise<Found | null> {
  const { results } = await env.AUTH_DB
    .prepare(`SELECT o."id", o."name" FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ?`)
    .bind(userId)
    .all<{ id: string; name: string }>();
  const found = await Promise.all(
    results.map(async ({ id: orgId, name }) => {
      const approval = await userStateFor({ orgId, userId }).getApproval(id);
      return approval ? { orgId, company: name, approval } : null;
    }),
  );
  return found.find((f) => f !== null) ?? null;
}

const APPROVED = "You approved this. Go back to the chat and say “continue”.";

function question({ approval, company }: Found, person: Person): Response {
  const details = approval.details ? `<h2>The full text</h2><pre>${shown(approval.details)}</pre>` : "";
  return page(
    200,
    "Do you approve this?",
    `
<p>Your AI app wants to do this for <strong>${shown(company)}</strong>:</p>
<p class="ask">${shown(approval.summary)}</p>
${details}
<form method="post" action="${APPROVE_PATH}">
  <input type="hidden" name="id" value="${escapeHtml(approval.id)}">
  <button type="submit" name="decision" value="approve">Approve</button>
  <button type="submit" name="decision" value="decline">Don’t approve</button>
</form>
<p class="muted">Approve only if you asked for exactly this. If you didn’t, or something looks wrong, choose “Don’t approve” and nothing will be changed. You have a few minutes to answer.</p>
<p class="muted">Signed in as ${shown(person.email)}. <button type="button" id="sign-out">Sign out</button></p>`,
    SIGN_OUT,
  );
}

/** Only a form on our own page: the browser says where a POST comes from, and a page can't fake it. */
function fromOurPage(request: Request, env: Env): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  return request.headers.get("Origin") === new URL(env.BETTER_AUTH_URL).origin && (site === null || site === "same-origin");
}

export async function handleApproval(request: Request, env: Env): Promise<Response> {
  try {
    return await answer(request, env);
  } catch (error) {
    safeConsole.error(JSON.stringify({ event: "approval_page_error", code: errorCode(error) }));
    return message(500, "Something went wrong", "Something went wrong on our side. Reload this page to see whether your answer was saved.");
  }
}

async function answer(request: Request, env: Env): Promise<Response> {
  const post = request.method === "POST";
  if (!post && request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });

  let fields: URLSearchParams = new URL(request.url).searchParams;
  if (post) {
    if (!fromOurPage(request, env)) return message(403, "Not accepted", "That answer didn't come from Stockroom's own page, so it was ignored. Nothing was changed. Open the link from your chat again.");
    fields = new URLSearchParams((await readTextWithin(request, MAX_FORM_BYTES)) ?? "");
  }
  const id = RequestId.safeParse(fields.get("id"));
  const decision = Decision.safeParse(fields.get("decision"));
  if (!id.success || (post && !decision.success)) {
    return message(400, "This link doesn't work", "This link is incomplete, so there is nothing to answer. Nothing was changed. Open the link from your chat again.");
  }

  const session = await createAuth(env).api.getSession({ headers: request.headers });
  if (!session) return signIn(post ? 401 : 200);
  const person: Person = { id: session.user.id, email: session.user.email };

  const found = await find(env, person.id, id.data);
  if (!found) return message(404, "Nothing to answer", NOT_OPEN, person);
  const { approval, orgId } = found;
  const who = { orgId, userId: person.id, requestId: approval.requestId };
  const state = userStateFor(who);

  if (approval.expired) {
    if (await state.dropApproval(approval.id)) logDecision(approval.tool, who, "expired");
    return message(200, "Too late", EXPIRED, person);
  }
  // Read now, not when the question was asked: they may have been removed or demoted since.
  const role = await currentRole(env.AUTH_DB, person.id, orgId);
  if (!role) return message(404, "Nothing to answer", NOT_OPEN, person);
  if (approval.access === "admin" && role !== "admin") return message(403, "Admins only", ADMIN_ONLY_MESSAGE, person);

  if (!post || !decision.success) {
    if (approval.status === "approved") return message(200, "Approved", APPROVED, person);
    if (approval.status === "declined") return message(200, "Not approved", DECLINED, person);
    return question(found, person);
  }

  const started = Date.now();
  const chosen = decision.data === "approve" ? "approved" : "declined";
  const { status, changed } = await state.decideApproval(approval.id, chosen);
  if (changed) logDecision(approval.tool, who, chosen, Date.now() - started);
  if (status === "approved") return message(200, "Approved", APPROVED, person);
  if (status === "declined") return message(200, "Not approved", DECLINED, person);
  return message(404, "Nothing to answer", NOT_OPEN, person);
}
