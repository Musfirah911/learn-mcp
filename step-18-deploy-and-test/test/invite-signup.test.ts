import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { inviteMember } from "../src/company/members";
import { openSession } from "./oauth";

// Which company a new account gets (TENANCY.md section 5). Sign-in data only, so no Postgres:
// part of the fast set.

const testEnv = env as unknown as Env;
const ORIGIN = "http://localhost";
const PASSWORD = "test-password-123";

function post(path: string, body: unknown, cookie?: string): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    }),
  );
}

async function signUp(email: string, extra: Record<string, unknown> = {}): Promise<{ userId: string; cookie: string }> {
  const response = await post("/sign-up/email", { name: "New Person", email, password: PASSWORD, ...extra });
  expect(response.status, await response.clone().text()).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  return { userId: user.id, cookie: response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

async function companies(userId: string): Promise<{ organizationId: string; role: string }[]> {
  const { results } = await testEnv.AUTH_DB.prepare(`SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .all<{ organizationId: string; role: string }>();
  return results;
}

/** An admin of their own company invites an address, through the same code invite_member uses. */
async function invite(email: string, role: "admin" | "member" = "member"): Promise<{ invitationId: string; orgId: string }> {
  const admin = await openSession(`inviter-of-${email}`);
  const [{ organizationId } = { organizationId: "" }] = await companies(admin.userId);
  const outcome = await inviteMember(testEnv, { orgId: organizationId, userId: admin.userId, role: "admin" } as never, email, role);
  if (!outcome.ok) throw new Error(outcome.reason);
  return { invitationId: outcome.invitationId, orgId: organizationId };
}

const expire = (invitationId: string) =>
  testEnv.AUTH_DB.prepare(`UPDATE "invitation" SET "expiresAt" = ? WHERE "id" = ?`).bind(new Date(Date.now() - 60_000).toISOString(), invitationId).run();

const verify = (userId: string) => testEnv.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`).bind(userId).run();

/** Where an AI app's connection sends a signed-in person next: /consent, or /select-company. */
async function connect(cookie: string): Promise<string> {
  const registration = await post("/oauth2/register", {
    client_name: "vitest",
    redirect_uris: [`${ORIGIN}/callback`],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
  const { client_id } = (await registration.json()) as { client_id: string };
  const url = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: `${ORIGIN}/callback`,
    scope: "openid",
    code_challenge: "A".repeat(43),
    code_challenge_method: "S256",
    state: "s",
    resource: `${ORIGIN}/mcp`,
  }).toString();
  const response = await exports.default!.fetch(new Request(url, { headers: { Cookie: cookie }, redirect: "manual" }));
  return new URL(response.headers.get("Location") ?? "", ORIGIN).pathname;
}

describe("signing up", () => {
  it("without an invitation gives the person their own company, as admin", async () => {
    const person = await signUp("plain@example.com");
    expect(await companies(person.userId)).toEqual([{ organizationId: expect.any(String), role: "admin" }]);
  });

  it("through a valid invitation creates no company, and accepting joins only that one, as the invited role", async () => {
    const { invitationId, orgId } = await invite("joiner@example.com");
    const person = await signUp("Joiner@Example.com", { invitationId });
    expect(await companies(person.userId)).toEqual([]);

    // The email check is as strict as before: nothing until the address is verified.
    let response = await post("/organization/accept-invitation", { invitationId }, person.cookie);
    expect(response.status).toBe(403);
    expect(await companies(person.userId)).toEqual([]);

    await verify(person.userId);
    response = await post("/organization/accept-invitation", { invitationId }, person.cookie);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await companies(person.userId)).toEqual([{ organizationId: orgId, role: "member" }]);
    expect(await connect(person.cookie)).toBe("/consent");
    expect(await companies(person.userId)).toHaveLength(1);
  });

  it("with an invitation for a different email gives the person their own company", async () => {
    const { invitationId, orgId } = await invite("intended@example.com");
    const person = await signUp("someone-else@example.com", { invitationId });
    const mine = await companies(person.userId);
    expect(mine).toEqual([{ organizationId: expect.any(String), role: "admin" }]);
    expect(mine[0]?.organizationId).not.toBe(orgId);
  });

  it("with an expired invitation gives the person their own company", async () => {
    const { invitationId } = await invite("late@example.com");
    await expire(invitationId);
    const person = await signUp("late@example.com", { invitationId });
    expect(await companies(person.userId)).toEqual([{ organizationId: expect.any(String), role: "admin" }]);
  });

  it.each([["made-up-id"], [123], [{ id: "x" }]])("with %j as the invitation gives the person their own company", async (invitationId) => {
    const person = await signUp(`junk-${JSON.stringify(invitationId).replace(/\W/g, "")}@example.com`, { invitationId });
    expect(await companies(person.userId)).toHaveLength(1);
  });
});

describe("an invited person who never accepts", () => {
  it("is asked to deal with the invitation while it is still open", async () => {
    const { invitationId } = await invite("waiting@example.com");
    const person = await signUp("waiting@example.com", { invitationId });
    expect(await connect(person.cookie)).toBe("/select-company");
    expect(await companies(person.userId)).toEqual([]);
  });

  it.each(["expired", "rejected", "canceled"])("gets their own company at the next connection once it is %s", async (end) => {
    const email = `${end}-later@example.com`;
    const { invitationId, orgId } = await invite(email);
    const person = await signUp(email, { invitationId });
    if (end === "expired") await expire(invitationId);
    else await testEnv.AUTH_DB.prepare(`UPDATE "invitation" SET "status" = ? WHERE "id" = ?`).bind(end, invitationId).run();

    expect(await connect(person.cookie)).toBe("/consent");
    const mine = await companies(person.userId);
    expect(mine).toEqual([{ organizationId: expect.any(String), role: "admin" }]);
    expect(mine[0]?.organizationId).not.toBe(orgId);
  });

  it("leaves an existing account with no company and no invitation as it was", async () => {
    const person = await signUp("old-account@example.com");
    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(person.userId).run();
    expect(await connect(person.cookie)).toBe("/select-company");
    expect(await companies(person.userId)).toEqual([]);
  });
});

describe("the pages say what happens", () => {
  it("sends the invitation ID when an account is created from the invitation page", async () => {
    const page = await (await exports.default!.fetch(new Request(`${ORIGIN}/accept-invitation?id=x`))).text();
    expect(page).toMatch(/sign-up\/email", \{ \.\.\.credentials\(\), name, invitationId \}/);
    expect(page).toContain("company of your own");
  });

  it("explains an empty company list in plain words", async () => {
    const page = await (await exports.default!.fetch(new Request(`${ORIGIN}/select-company`))).text();
    expect(page).toContain("You aren't in a company yet");
  });
});
