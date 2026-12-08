import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ToolResult, orgIdOf, rpcReply } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// The KV notes isolation tests left with the notes. The company-scoping tests
// for the sales tools join this file once those tools exist.

const testEnv = env as unknown as Env;

/** Calls a tool as a particular signed-in user. */
async function callAs(user: SignedInUser, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { result, error } = await rpcReply<ToolResult>("tools/call", { name, arguments: args }, name, user.accessToken);
  if (!result) throw new Error(`Expected a tool result, got ${JSON.stringify(error)}`);
  return result;
}

// Two real users, each signed in through the OAuth flow with their own token.
let alice: SignedInUser;
let bob: SignedInUser;

beforeAll(async () => {
  alice = await signInWithOAuth("alice@example.com");
  bob = await signInWithOAuth("bob@example.com");
});

describe("list_company_members is for admins only", () => {
  it("lists the company's members for an admin", async () => {
    const result = await callAs(alice, "list_company_members");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      members: [expect.objectContaining({ email: "alice@example.com", role: "admin" })],
      truncated: false,
    });
  });

  it("doesn't show one company's members to another company's admin", async () => {
    const result = await callAs(bob, "list_company_members");
    const emails = (result.structuredContent as { members: { email: string }[] }).members.map((m) => m.email);
    expect(emails).toEqual(["bob@example.com"]);
  });

  it("answers a clear 403-style error to a member", async () => {
    // Demote Bob to member in his company. The guard reads the role on every
    // request, so his existing token now acts as a member.
    await testEnv.AUTH_DB
      .prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`)
      .bind(bob.userId)
      .run();

    const result = await callAs(bob, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^Forbidden \(403\): only a company admin/);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe("two users in the same company", () => {
  let carol: SignedInUser;

  beforeAll(async () => {
    // Carol signs up (getting a personal company), then her only membership is
    // moved into Alice's company as a member, and she connects again.
    const first = await signInWithOAuth("carol@example.com");
    await testEnv.AUTH_DB
      .prepare(`UPDATE "member" SET "organizationId" = ?, "role" = 'member' WHERE "userId" = ?`)
      .bind(await orgIdOf(alice.userId), first.userId)
      .run();
    carol = await signInWithOAuth("carol@example.com");
  });

  it("puts Carol's token in Alice's company", async () => {
    const payload = JSON.parse(atob(carol.accessToken.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
    expect(payload.org_id).toBe(await orgIdOf(alice.userId));
  });

  it("shows both of them to the admin, and refuses the member", async () => {
    const admin = await callAs(alice, "list_company_members");
    const members = (admin.structuredContent as { members: { email: string; role: string }[] }).members;
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: "alice@example.com", role: "admin" }),
        expect.objectContaining({ email: "carol@example.com", role: "member" }),
      ]),
    );
    expect((await callAs(carol, "list_company_members")).isError).toBe(true);
  });
});
