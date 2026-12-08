/**
 * The three pages a user sees while connecting the server from Claude or
 * ChatGPT: sign in, pick a company, then approve the connection.
 *
 * Better Auth redirects to each page with a signed OAuth query string. Each
 * page posts that query back unchanged as `oauth_query`, which lets Better
 * Auth resume the authorization and tell the page where to go next.
 *
 * The pages are static: nothing from the request or the database is written
 * into the HTML on the server. Names come from Better Auth's JSON API and are
 * shown with textContent, so there is nothing to escape and nothing to inject.
 */

export const PAGE_PATHS = ["/sign-in", "/select-company", "/consent"] as const;
export type PagePath = (typeof PAGE_PATHS)[number];

export function isPagePath(pathname: string): pathname is PagePath {
  return (PAGE_PATHS as readonly string[]).includes(pathname);
}

export function renderPage(path: PagePath): Response {
  // A fresh nonce per response lets only our own inline script run.
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const body = PAGES[path];
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${body.title} · Stockroom sales</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: .8rem; }
  input, select { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .55rem 1rem; font: inherit; cursor: pointer; }
  .error { color: #b42318; min-height: 1.5em; }
  .muted { color: #59636e; font-size: .9rem; }
  code { word-break: break-all; }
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

// Calls Better Auth's JSON API with the session cookie, then follows its redirect.
async function post(path, body) {
  const response = await fetch("/api/auth" + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error_description || "Something went wrong. Try again.");
  return data;
}
function follow(data) {
  if (data && data.url) location.href = data.url;
  else showError("Signed in, but the app didn't say where to go next. Start connecting again.");
}
${body.script}
</script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Only our nonce'd script, our own origin for fetches, no framing.
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "Referrer-Policy": "no-referrer",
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
</form>`,
    script: `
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
    for (const company of companies) {
      const option = document.createElement("option");
      option.value = company.id;
      option.textContent = company.name;
      select.append(option);
    }
  })
  .catch(() => showError("Couldn't load your companies. Reload the page."));
document.getElementById("continue").addEventListener("click", async () => {
  try {
    await post("/organization/set-active", { organizationId: select.value });
    follow(await post("/oauth2/continue", { postLogin: true }));
  } catch (e) { showError(e.message); }
});`,
  },

  "/consent": {
    title: "Allow access?",
    html: `
<p>An AI app wants to read your company's sales data on your behalf.</p>
<p class="muted">App: <code id="client"></code><br>Access: <code id="scope"></code></p>
<button type="button" id="allow">Allow</button>
<button type="button" id="deny">Deny</button>`,
    script: `
const params = new URLSearchParams(location.search);
document.getElementById("client").textContent = params.get("client_id") || "unknown";
document.getElementById("scope").textContent = params.get("scope") || "";
const answer = (accept) => async () => {
  try { follow(await post("/oauth2/consent", { accept })); } catch (e) { showError(e.message); }
};
document.getElementById("allow").addEventListener("click", answer(true));
document.getElementById("deny").addEventListener("click", answer(false));`,
  },
};
