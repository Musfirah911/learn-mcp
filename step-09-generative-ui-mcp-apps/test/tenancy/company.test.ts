import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withOwnerDb } from "../db";
import { type ToolResult, callToolAs, orgIdOf, postRpc } from "../helpers";
import { type SignedInUser, signInWithOAuth } from "../oauth";

// The company tools through /mcp with real tokens: list_my_companies, the
// settings (Neon + KV cache) and the member tools (D1 through Better Auth's
// adapter), plus accepting an invitation on /accept-invitation. Every refusal
// a member or another company should get is tried.

const testEnv = env as unknown as Env;
const ORIGIN = "http://localhost";

let admin: SignedInUser; // admin of their own company
let adminOrg: string;
let other: SignedInUser; // admin of another company
let otherOrg: string;

beforeAll(async () => {
  admin = await signInWithOAuth("company-admin@example.com");
  adminOrg = await orgIdOf(admin.userId);
  other = await signInWithOAuth("company-other@example.com");
  otherOrg = await orgIdOf(other.userId);
});

const text = (result: ToolResult) => result.content[0]?.text ?? "";

/** Makes the user a plain member in their company, as of their next call. */
const demote = (userId: string) =>
  testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(userId).run();

/** Signs a user up (or in) in a browser, returning their session cookie. */
async function browserSession(email: string, password = "test-password-123"): Promise<{ userId: string; cookie: string }> {
  let response = await authPost("/sign-up/email", { name: email.split("@")[0], email, password });
  if (response.status !== 200) response = await authPost("/sign-in/email", { email, password });
  expect(response.status, await response.clone().text()).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { userId: user.id, cookie };
}

function authPost(path: string, body: unknown, cookie?: string): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

/** Puts a user into one company only (their personal one goes), so OAuth needs no company picker. */
async function onlyMemberOf(userId: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await testEnv.AUTH_DB.batch([
    testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(userId),
    testEnv.AUTH_DB
      .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()),
  ]);
}

// ------------------------------------------------------------ list_my_companies

describe("list_my_companies", () => {
  it("lists only the caller's own companies, marks the current one, and says to reconnect to switch", async () => {
    // The admin also joins the other company, so they are in two.
    const { userId } = await browserSession("company-two@example.com");
    await testEnv.AUTH_DB
      .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), otherOrg, userId, new Date().toISOString())
      .run();
    const personal = (
      await testEnv.AUTH_DB.prepare(`SELECT "organizationId" AS id FROM "member" WHERE "userId" = ? AND "organizationId" <> ?`)
        .bind(userId, otherOrg)
        .first<{ id: string }>()
    )!.id;
    // Connect for the other company only (OAuth with one membership needs no picker).
    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(userId, personal).run();
    const two = await signInWithOAuth("company-two@example.com");
    await testEnv.AUTH_DB
      .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), personal, userId, new Date().toISOString())
      .run();

    const result = await callToolAs(two.accessToken, "list_my_companies");
    expect(result.isError).toBeFalsy();
    const { companies } = result.structuredContent as { companies: { name: string; role: string; current: boolean }[] };
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([{ name: "company-other's company", role: "member", current: true }]);
    expect(companies.find((c) => !c.current)?.role).toBe("admin");
    expect(text(result)).toMatch(/disconnect this app .* connect it again/);
    // No company IDs reach the model.
    expect(JSON.stringify(result)).not.toContain(otherOrg);
    expect(JSON.stringify(result)).not.toContain(personal);
  });

  it("never shows another user's companies", async () => {
    const result = await callToolAs(other.accessToken, "list_my_companies");
    const { companies } = result.structuredContent as { companies: { name: string }[] };
    expect(companies.map((c) => c.name)).toEqual(["company-other's company"]);
  });
});

// ------------------------------------------------------------ settings

describe("company settings", () => {
  const cacheKey = (orgId: string) => `org:${orgId}:settings`;

  it("starts at the onboarding defaults and is cached under org:<orgId>:settings", async () => {
    await testEnv.SETTINGS_CACHE.delete(cacheKey(adminOrg));
    const result = await callToolAs(admin.accessToken, "get_company_settings");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0 });
    expect(await testEnv.SETTINGS_CACHE.get(cacheKey(adminOrg), "json")).toMatchObject({ orgId: adminOrg, currency: "USD" });
  });

  it("refuses a member's update with a 403, and changes nothing", async () => {
    const member = await signInWithOAuth("company-member@example.com");
    const memberOrg = await orgIdOf(member.userId);
    await demote(member.userId);

    const result = await callToolAs(member.accessToken, "update_company_settings", { currency: "EUR" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Forbidden \(403\): only a company admin/);
    expect(result.structuredContent).toBeUndefined();

    // A member may still read them, and they are unchanged.
    const read = await callToolAs(member.accessToken, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "USD" });
    await withOwnerDb(async (db) => {
      const { rows } = await db.query(`SELECT currency FROM public.company_settings WHERE org_id = $1`, [memberOrg]);
      expect(rows).toEqual([{ currency: "USD" }]);
    });
  });

  it("lets an admin update Neon, clears the cache, and leaves other companies alone", async () => {
    await callToolAs(admin.accessToken, "get_company_settings"); // fills the cache
    await callToolAs(other.accessToken, "get_company_settings");

    const result = await callToolAs(admin.accessToken, "update_company_settings", {
      currency: "pkr",
      fiscal_year_start_month: 7,
      sales_threshold: 2500.5,
    });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 2500.5 });
    expect(text(result)).toContain("July");

    expect(await testEnv.SETTINGS_CACHE.get(cacheKey(adminOrg))).toBeNull();
    const read = await callToolAs(admin.accessToken, "get_company_settings");
    expect(read.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7 });

    // Only the given values change.
    const partial = await callToolAs(admin.accessToken, "update_company_settings", { sales_threshold: 10 });
    expect(partial.structuredContent).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 10 });

    await withOwnerDb(async (db) => {
      const { rows } = await db.query(
        `SELECT org_id, currency, updated_by FROM public.company_settings WHERE org_id = ANY($1) ORDER BY org_id`,
        [[adminOrg, otherOrg]],
      );
      expect(rows).toEqual(
        expect.arrayContaining([
          { org_id: adminOrg, currency: "PKR", updated_by: admin.userId },
          { org_id: otherOrg, currency: "USD", updated_by: null },
        ]),
      );
    });
    expect(await testEnv.SETTINGS_CACHE.get(cacheKey(otherOrg), "json")).toMatchObject({ currency: "USD" });
    const others = await callToolAs(other.accessToken, "get_company_settings");
    expect(others.structuredContent).toMatchObject({ currency: "USD" });
  });

  it("ignores a cached copy that belongs to another company, even under the caller's key", async () => {
    // A poisoned entry: the admin's settings stored under the other company's key.
    await testEnv.SETTINGS_CACHE.put(
      cacheKey(otherOrg),
      JSON.stringify({ orgId: adminOrg, currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 10, updated_at: new Date().toISOString() }),
    );
    const result = await callToolAs(other.accessToken, "get_company_settings");
    expect(result.structuredContent).toMatchObject({ currency: "USD" });
  });

  it.each([
    [{}, /at least one of currency/],
    [{ currency: "US" }, /three-letter ISO 4217/],
    [{ currency: "ZZZ" }, /isn't a known ISO 4217/],
    [{ fiscal_year_start_month: 13 }, /from 1 \(January\) to 12/],
    [{ fiscal_year_start_month: 2.5 }, /whole number/],
    [{ sales_threshold: -1 }, /can't be negative/],
    [{ sales_threshold: 1.234 }, /two decimal places/],
  ])("refuses %j with a message that says what to fix", async (args, message) => {
    const result = await callToolAs(admin.accessToken, "update_company_settings", args);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(message);
  });

  it("fails closed for a company with no settings row: no shared default", async () => {
    const bare = await signInWithOAuth("company-bare@example.com");
    const bareOrg = await orgIdOf(bare.userId);
    await withOwnerDb((db) => db.query(`DELETE FROM public.company_settings WHERE org_id = $1`, [bareOrg]));
    await testEnv.SETTINGS_CACHE.delete(cacheKey(bareOrg));

    const read = await callToolAs(bare.accessToken, "get_company_settings");
    expect(read.isError).toBe(true);
    expect(text(read)).toMatch(/no settings yet/);
    const write = await callToolAs(bare.accessToken, "update_company_settings", { currency: "EUR" });
    expect(write.isError).toBe(true);
    expect(text(write)).toMatch(/Nothing was changed/);
  });
});

// ------------------------------------------------------------ invitations

/** The invitation ID in an accept_url. */
const invitationIdOf = (result: ToolResult) =>
  new URL((result.structuredContent as { accept_url: string }).accept_url).searchParams.get("id")!;

describe("invite_member", () => {
  it("refuses a member with a 403 and makes no invitation", async () => {
    const member = await signInWithOAuth("invite-member-only@example.com");
    await demote(member.userId);
    const result = await callToolAs(member.accessToken, "invite_member", { email: "someone@example.com" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Forbidden \(403\): only a company admin can invite/);
    const row = await testEnv.AUTH_DB.prepare(`SELECT 1 FROM "invitation" WHERE "email" = 'someone@example.com'`).first();
    expect(row).toBeNull();
  });

  it("invites into the caller's company only, returns the accept link, and repeats safely", async () => {
    const first = await callToolAs(admin.accessToken, "invite_member", { email: "New.Hire@Example.com" });
    expect(first.isError, text(first)).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email: "new.hire@example.com", role: "member", status: "created" });
    expect((first.structuredContent as { accept_url: string }).accept_url).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);
    expect(text(first)).toMatch(/sends no email/);

    const id = invitationIdOf(first);
    const row = await testEnv.AUTH_DB
      .prepare(`SELECT "organizationId", "inviterId", "status", "role" FROM "invitation" WHERE "id" = ?`)
      .bind(id)
      .first();
    expect(row).toEqual({ organizationId: adminOrg, inviterId: admin.userId, status: "pending", role: "member" });

    const again = await callToolAs(admin.accessToken, "invite_member", { email: "new.hire@example.com" });
    expect(again.structuredContent).toMatchObject({ status: "existing" });
    expect(invitationIdOf(again)).toBe(id);

    const asAdmin = await callToolAs(admin.accessToken, "invite_member", { email: "new.hire@example.com", role: "admin" });
    expect(asAdmin.structuredContent).toMatchObject({ status: "replaced", role: "admin" });
    const old = await testEnv.AUTH_DB.prepare(`SELECT "status" FROM "invitation" WHERE "id" = ?`).bind(id).first();
    expect(old).toEqual({ status: "canceled" });
  });

  it("refuses someone who is already a member", async () => {
    const result = await callToolAs(admin.accessToken, "invite_member", { email: admin.email });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/already a member of your company/);
  });
});

describe("accepting an invitation on /accept-invitation", () => {
  let invitationId: string;

  beforeAll(async () => {
    const result = await callToolAs(admin.accessToken, "invite_member", { email: "invitee@example.com" });
    invitationId = invitationIdOf(result);
  });

  it("serves the page", async () => {
    const response = await exports.default!.fetch(new Request(`${ORIGIN}/accept-invitation?id=${invitationId}`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Join a company");
  });

  it("is refused for a signed-in user with a different email", async () => {
    const stranger = await browserSession("invite-stranger@example.com");
    await testEnv.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`).bind(stranger.userId).run();
    const response = await authPost("/organization/accept-invitation", { invitationId }, stranger.cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION");
  });

  it("is refused while the matching email isn't verified, then accepted once it is", async () => {
    // Anyone can sign up with any address: this is the impostor case.
    const invitee = await browserSession("invitee@example.com");
    let response = await authPost("/organization/accept-invitation", { invitationId }, invitee.cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("EMAIL_VERIFICATION");
    expect(
      await testEnv.AUTH_DB.prepare(`SELECT 1 FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(invitee.userId, adminOrg).first(),
    ).toBeNull();

    // What an operator does by hand once they've checked the address.
    await testEnv.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`).bind(invitee.userId).run();
    response = await authPost("/organization/accept-invitation", { invitationId }, invitee.cookie);
    expect(response.status, await response.clone().text()).toBe(200);
    const member = await testEnv.AUTH_DB
      .prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(invitee.userId, adminOrg)
      .first();
    expect(member).toEqual({ role: "member" });
  });
});

// ------------------------------------------------------------ remove_member

describe("remove_member", () => {
  it("refuses a member with a 403", async () => {
    const member = await signInWithOAuth("remove-member-only@example.com");
    await demote(member.userId);
    const result = await callToolAs(member.accessToken, "remove_member", { email: "anyone@example.com" });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/^Forbidden \(403\): only a company admin can remove/);
  });

  it("removes a member, whose very next call is refused with the same token", async () => {
    const leaver = await browserSession("leaver@example.com");
    await onlyMemberOf(leaver.userId, adminOrg, "member");
    const connected = await signInWithOAuth("leaver@example.com");
    expect((await callToolAs(connected.accessToken, "get_company_settings")).isError).toBeFalsy();

    // A pending invitation for the same address is cancelled with them.
    await testEnv.AUTH_DB
      .prepare(
        `INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
         VALUES (?, ?, 'leaver@example.com', 'admin', 'pending', ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), adminOrg, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString(), admin.userId)
      .run();

    const result = await callToolAs(admin.accessToken, "remove_member", { email: "Leaver@example.com" });
    expect(result.isError, text(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ email: "leaver@example.com", role: "member", cancelled_invitations: 1 });

    const { status, body } = await postRpc(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      "get_company_settings",
      connected.accessToken,
    );
    expect(status).toBe(403);
    expect(JSON.stringify(body)).toMatch(/not a member of this company/);
  });

  it("answers the same for an unknown address and for someone in another company", async () => {
    const unknown = await callToolAs(admin.accessToken, "remove_member", { email: "zz-nobody@example.com" });
    const elsewhere = await callToolAs(admin.accessToken, "remove_member", { email: other.email });
    expect(unknown.isError).toBe(true);
    expect(elsewhere.isError).toBe(true);
    expect(text(elsewhere).replace(other.email, "<email>")).toBe(text(unknown).replace("zz-nobody@example.com", "<email>"));
    // And the other company's admin is still there.
    expect((await callToolAs(other.accessToken, "get_company_settings")).isError).toBeFalsy();
  });

  it("won't let an admin remove themselves", async () => {
    const result = await callToolAs(admin.accessToken, "remove_member", { email: admin.email });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/can't remove yourself/);
  });
});
