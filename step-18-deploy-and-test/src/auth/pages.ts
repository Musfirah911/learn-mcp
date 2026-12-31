/**
 * The three pages a user sees while connecting the server from Claude or
 * ChatGPT: sign in, pick a company, then approve the connection. Plus
 * /accept-invitation, where someone invited with invite_member joins.
 *
 * Better Auth redirects to each page with a signed OAuth query string. Each
 * page posts that query back unchanged as `oauth_query`, which lets Better
 * Auth resume the authorization and tell the page where to go next.
 *
 * The pages are static: nothing from the request or the database is written
 * into the HTML on the server. Names come from Better Auth's JSON API and are
 * shown with textContent, so there is nothing to escape and nothing to inject.
 *
 * htmlPage, the frame around them, is shared with the approval page
 * (src/confirm/page.ts), which does write names into its HTML and escapes them.
 */

import { SCOPE_DESCRIPTIONS } from "./scopes";

export const PAGE_PATHS = ["/sign-in", "/select-company", "/consent", "/accept-invitation"] as const;
export type PagePath = (typeof PAGE_PATHS)[number];

export function isPagePath(pathname: string): pathname is PagePath {
  return (PAGE_PATHS as readonly string[]).includes(pathname);
}

export function renderPage(path: PagePath): Response {
  return htmlPage(PAGES[path]);
}

/** One of our pages. `title`, `html` and `script` go in as they are: a caller with someone else's text must escape it first. */
export function htmlPage(body: { title: string; html: string; script: string; status?: number; referrerPolicy?: "no-referrer" | "same-origin" }): Response {
  // A fresh nonce per response lets only our own inline script run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${body.title} · Stockroom sales</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  h2 { font-size: 1.1rem; margin-top: 2rem; }
  label { display: block; margin-top: .8rem; }
  input, select { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; font: inherit; cursor: pointer; }
  .error { color: #b42318; min-height: 1.5em; }
  .muted { color: #59636e; font-size: .9rem; }
  code { word-break: break-all; }
  .ask, pre { font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; border: 1px solid #d1d9e0; border-radius: 6px; padding: .8rem; }
  pre { max-height: 24rem; overflow: auto; }
</style>
</head>
<body>
<h1>${body.title}</h1>
${body.html}
<p class="error" id="error" role="alert"></p>
<script nonce="${nonce}">
// The signed query Better Auth sent us here with, passed back unchanged.
const oauthQuery = location.search.slice(1);
const showError = (message) => { document.getElementById("error").textContent = message; };

// Better Auth's own error text can be technical, so a failed call is shown only as
// one of these plain sentences, chosen by its error code or its HTTP status.
const KNOWN_ERRORS = {
  INVALID_EMAIL_OR_PASSWORD: "That email and password don't match an account. Check them and try again, or choose “Create account” if you're new.",
  USER_ALREADY_EXISTS: "There is already an account with that email. Choose “Sign in” instead, or use a different email.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "There is already an account with that email. Choose “Sign in” instead, or use a different email.",
  INVALID_EMAIL: "That doesn't look like an email address. Check it and try again.",
  PASSWORD_TOO_SHORT: "That password is too short. Use at least 8 characters.",
  PASSWORD_TOO_LONG: "That password is too long. Use a shorter one.",
};
function plainError(status, data) {
  const known = KNOWN_ERRORS[(data && data.code) || ""];
  if (known) return known;
  // Cloudflare's own 503 (for example, over the CPU limit) is an HTML page, so only the status says what it is.
  if (status === 503) return "Stockroom is busy right now. Please wait a minute and try again.";
  if (status === 429) return "Too many tries in a short time. Wait a minute, then try again.";
  if (status >= 500) return "Something went wrong on our side. Please try again in a moment.";
  return "That didn't work. Please try again. If it keeps happening, go back to your AI app and start connecting again.";
}

// After a busy answer the name and email stay for another try; the password is typed again.
const clearPassword = () => { const field = document.getElementById("password"); if (field) field.value = ""; };

// Calls Better Auth's JSON API with the session cookie, then follows its redirect.
async function post(path, body) {
  const response = await fetch("/api/auth" + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
  });
  const data = await response.json().catch(() => ({}));
  // raw keeps Better Auth's own text for the one place that has to recognise it; it is never shown.
  if (!response.ok) {
    if (response.status === 503) clearPassword();
    throw Object.assign(new Error(plainError(response.status, data)), { raw: (data && data.message) || "" });
  }
  return data;
}
function follow(data) {
  if (data && data.url) location.href = data.url;
  else showError("You're signed in, but we couldn't tell where to send you next. Go back to your AI app and start connecting again.");
}
${body.script}
</script>
</body>
</html>`;

  return new Response(html, {
    status: body.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Only our nonce'd script, our own origin for fetches, no framing.
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      // The same as frame-ancestors, for older browsers.
      "X-Frame-Options": "DENY",
      "Referrer-Policy": body.referrerPolicy ?? "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const PAGES: Record<PagePath, { title: string; html: string; script: string }> = {
  "/sign-in": {
    title: "Sign in",
    html: `
<p class="muted">Sign in to connect your company's sales data to your AI app. New here? Fill in your name too and choose “Create account”.</p>
<form id="form">
  <label>Name (new accounts only) <input id="name" autocomplete="name"></label>
  <label>Email <input id="email" type="email" required autocomplete="email"></label>
  <label>Password <input id="password" type="password" required minlength="8" autocomplete="current-password"></label>
  <button type="submit" id="sign-in">Sign in</button>
  <button type="button" id="sign-up">Create account</button>
</form>
<h2>Or sign in with your company</h2>
<p class="muted">If your company signs in to Stockroom with its own accounts, enter your work email and you'll go to your company's sign-in page.</p>
<form id="sso-form">
  <label>Work email <input id="sso-email" type="email" required autocomplete="email"></label>
  <button type="submit">Continue with company sign-in</button>
</form>`,
    script: `
// The SSO callback sends failures back here with ?error=...
const ssoError = new URLSearchParams(location.search).get("error");
if (ssoError) showError("Company sign-in didn't finish, so you weren't signed in. Go back to your AI app and start connecting again. If it keeps happening, ask Stockroom support.");

// oauth_query (added by post) carries the AI app's authorization through the
// company's identity provider and back, so the flow resumes after it.
document.getElementById("sso-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    follow(await post("/sign-in/sso", {
      email: document.getElementById("sso-email").value,
      providerType: "oidc",
      callbackURL: "/sign-in",
      errorCallbackURL: "/sign-in",
    }));
  } catch (e) { showError(e.raw === "No provider found for the issuer" ? "Your company doesn't sign in to Stockroom this way. Use your email and password above." : e.message); }
});

const values = () => ({
  email: document.getElementById("email").value,
  password: document.getElementById("password").value,
});
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try { follow(await post("/sign-in/email", values())); } catch (e) { showError(e.message); }
});
document.getElementById("sign-up").addEventListener("click", async () => {
  const name = document.getElementById("name").value.trim();
  if (!name) return showError("Enter your name to create an account.");
  try { follow(await post("/sign-up/email", { ...values(), name })); } catch (e) { showError(e.message); }
});`,
  },

  "/select-company": {
    title: "Choose a company",
    html: `
<p class="muted">Which company is this connection for? Your AI app will only see that company's data.</p>
<label>Company <select id="company"></select></label>
<button type="button" id="continue">Continue</button>`,
    script: `
const select = document.getElementById("company");
fetch("/api/auth/organization/list", { credentials: "same-origin" })
  .then((r) => r.json())
  .then((companies) => {
    if (companies.length === 0) {
      document.getElementById("continue").disabled = true;
      return showError("You aren't in a company yet. If you were invited, open your invitation link and accept it (your email address must be verified first: ask Stockroom support), then connect your AI app again. If the invitation expires or is cancelled, you get a company of your own the next time you connect.");
    }
    for (const company of companies) {
      const option = document.createElement("option");
      option.value = company.id;
      option.textContent = company.name;
      select.append(option);
    }
  })
  .catch(() => showError("We couldn't load your companies, so you can't choose one yet. Reload this page. If it keeps happening, go back to your AI app and start connecting again."));
document.getElementById("continue").addEventListener("click", async () => {
  try {
    await post("/organization/set-active", { organizationId: select.value });
    follow(await post("/oauth2/continue", { postLogin: true }));
  } catch (e) { showError(e.message); }
});`,
  },

  // Anyone can register an app with its own name and return address (Dynamic
  // Client Registration is open), so this page shows what the person needs to
  // decide: the app's name, WHERE it will send them back to, and what it may do.
  // The name is the app's own claim and the host is not: the host comes from the
  // signed query Better Auth built after matching it to the app's registration.
  // SECURITY.md R4.
  "/consent": {
    title: "Allow access?",
    html: `
<p>An AI app wants to use your company's sales data on your behalf.</p>
<p>App name: <strong id="client-name">checking…</strong><br>
After you answer, it will send you to: <code id="redirect"></code></p>
<p class="muted">Anyone can choose any app name, so check the address above. Allow only if you started this connection yourself, from an app you use. If you didn't, choose Deny.</p>
<p>It will be able to:</p>
<ul id="scopes"></ul>
<p class="muted">App ID: <code id="client"></code></p>
<button type="button" id="allow">Allow</button>
<button type="button" id="deny">Deny</button>`,
    script: `
const SCOPE_WORDS = ${JSON.stringify(SCOPE_DESCRIPTIONS)};
const params = new URLSearchParams(location.search);
const clientId = params.get("client_id") || "";
document.getElementById("client").textContent = clientId || "unknown";

let redirectHost = "an address we couldn't read";
try { redirectHost = new URL(params.get("redirect_uri") || "").host || redirectHost; } catch (e) {}
document.getElementById("redirect").textContent = redirectHost;

for (const scope of (params.get("scope") || "").split(" ").filter(Boolean)) {
  const item = document.createElement("li");
  item.textContent = SCOPE_WORDS[scope] || "use a permission we don't recognise (" + scope + ")";
  document.getElementById("scopes").append(item);
}

// The signed-in user may read an app's public details: its name.
fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(clientId), { credentials: "same-origin", headers: { Accept: "application/json" } })
  .then((r) => (r.ok ? r.json() : null))
  .then((client) => { document.getElementById("client-name").textContent = (client && client.client_name) || "no name given"; })
  .catch(() => { document.getElementById("client-name").textContent = "no name given"; });

const answer = (accept) => async () => {
  try { follow(await post("/oauth2/consent", { accept })); } catch (e) { showError(e.message); }
};
document.getElementById("allow").addEventListener("click", answer(true));
document.getElementById("deny").addEventListener("click", answer(false));`,
  },

  // Where an invitee lands from the link invite_member returns. Not part of
  // the OAuth flow: it uses the browser session, and Better Auth's own
  // organization endpoints, which check that the signed-in user's email
  // matches the invitation and is verified (requireEmailVerificationOnInvitation
  // in src/auth/auth.ts). The page itself decides nothing.
  "/accept-invitation": {
    title: "Join a company",
    html: `
<div id="signed-out" hidden>
  <p class="muted">Sign in with the email address the invitation was sent to. New here? Fill in your name too and choose “Create account”.</p>
  <form id="form">
    <label>Name (new accounts only) <input id="name" autocomplete="name"></label>
    <label>Email <input id="email" type="email" required autocomplete="email"></label>
    <label>Password <input id="password" type="password" required minlength="8" autocomplete="current-password"></label>
    <button type="submit">Sign in</button>
    <button type="button" id="sign-up">Create account</button>
  </form>
</div>
<div id="invitation" hidden>
  <p><span id="inviter"></span> invited you to join <strong id="company"></strong> as <strong id="role"></strong>.</p>
  <button type="button" id="accept">Accept</button>
  <button type="button" id="reject">Decline</button>
</div>
<p id="done" hidden></p>
<p class="muted" id="who" hidden>Signed in as <span id="me"></span>. <button type="button" id="sign-out">Sign out</button></p>`,
    script: `
const invitationId = new URLSearchParams(location.search).get("id") || "";
const show = (id, on = true) => { document.getElementById(id).hidden = !on; };

// Better Auth's JSON API with the session cookie, without the OAuth query.
async function api(path, body) {
  const response = await fetch("/api/auth" + path, body === undefined
    ? { credentials: "same-origin", headers: { Accept: "application/json" } }
    : { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const code = (data && data.code) || "";
    if (code.includes("EMAIL_VERIFICATION")) {
      throw new Error("Your email address isn't verified yet, so you can't accept or decline. Stockroom sends no email: ask Stockroom support to verify your address, then reload this page. If you never accept, the invitation expires 48 hours after it was sent; connect your AI app after that and you get a company of your own.");
    }
    if (code === "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION") {
      throw new Error("This invitation is for a different email address. Sign out and sign in with the address it was sent to.");
    }
    if (code === "INVITATION_NOT_FOUND") {
      throw new Error("This invitation has expired, was cancelled, or was already used. Ask your admin for a new one.");
    }
    if (code === "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION") {
      throw new Error("You are already a member of this company. To use it from your AI app, disconnect and connect the app again.");
    }
    // Anything else on an invitation call: Better Auth's own text can be technical, so it is not shown.
    if (path.startsWith("/organization/") && response.status !== 503) {
      throw new Error("This invitation can't be used. It may have expired or been cancelled; ask your admin for a new one.");
    }
    if (response.status === 503) clearPassword();
    throw new Error(plainError(response.status, data));
  }
  return data;
}

async function load() {
  if (!invitationId) return showError("This link has no invitation in it. Ask your admin for the link again.");
  const session = await api("/get-session").catch(() => null);
  if (!session || !session.user) return show("signed-out");
  document.getElementById("me").textContent = session.user.email;
  show("who");
  try {
    const invitation = await api("/organization/get-invitation?id=" + encodeURIComponent(invitationId));
    document.getElementById("inviter").textContent = invitation.inviterEmail || "An admin";
    document.getElementById("company").textContent = invitation.organizationName || "a company";
    document.getElementById("role").textContent = invitation.role;
    show("invitation");
  } catch (e) { showError(e.message); }
}

const credentials = () => ({ email: document.getElementById("email").value, password: document.getElementById("password").value });
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try { await api("/sign-in/email", credentials()); location.reload(); } catch (e) { showError(e.message); }
});
document.getElementById("sign-up").addEventListener("click", async () => {
  const name = document.getElementById("name").value.trim();
  if (!name) return showError("Enter your name to create an account.");
  try { await api("/sign-up/email", { ...credentials(), name, invitationId }); location.reload(); } catch (e) { showError(e.message); }
});
document.getElementById("sign-out").addEventListener("click", async () => {
  await api("/sign-out", {}).catch(() => {});
  location.reload();
});
const finish = (message) => { show("invitation", false); document.getElementById("done").textContent = message; show("done"); showError(""); };
document.getElementById("accept").addEventListener("click", async () => {
  try {
    await api("/organization/accept-invitation", { invitationId });
    finish("You joined " + document.getElementById("company").textContent + ". To use it from your AI app, disconnect and connect the app again. If you're asked, choose this company.");
  } catch (e) { showError(e.message); }
});
document.getElementById("reject").addEventListener("click", async () => {
  try { await api("/organization/reject-invitation", { invitationId }); finish("You declined the invitation. If you have no other company, connect your AI app and you get a company of your own."); } catch (e) { showError(e.message); }
});
load();`,
  },
};
