import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { withOwnerDb } from "../db";
import { ADMIN_ONLY_TEXT, type ToolResult, callToolAs, orgIdOf } from "../helpers";
import { type SignedInUser, signInWithOAuth } from "../oauth";

// add_policy_document through /mcp: admin only, one passage per rule, replaces
// the old version in one transaction, and clear errors.

const testEnv = env as unknown as Env;
type Result = ToolResult & { structuredContent?: { passages: number; replaced: boolean } };

let admin: SignedInUser;
let adminOrg: string;
let member: SignedInUser;
let other: SignedInUser;
let otherOrg: string;

const V1 = "# Returns\n\n1. Returns are accepted within 30 days.\n2. Opened items carry a 15% fee.\n";
const V2 = "# Returns\n\n1. Returns are accepted within 14 days.\n";

const add = (user: SignedInUser, args: Record<string, unknown>) =>
  callToolAs(user.accessToken, "add_policy_document", args) as Promise<Result>;

async function stored(orgId: string, document: string) {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    const { rows } = await db.query<{ line: number; content: string }>(
      `SELECT line, content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line`,
      [orgId, document],
    );
    await db.query("ROLLBACK");
    return rows;
  });
}

beforeAll(async () => {
  admin = await signInWithOAuth("policy-admin@example.com");
  adminOrg = await orgIdOf(admin.userId);
  member = await signInWithOAuth("policy-member@example.com");
  await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(member.userId).run();
  other = await signInWithOAuth("policy-other@example.com");
  otherOrg = await orgIdOf(other.userId);
});

describe("add_policy_document", () => {
  it("stores one passage per rule, then replaces the old version", async () => {
    const first = await add(admin, { document: "returns", text: V1 });
    expect(first.structuredContent).toMatchObject({ passages: 2, replaced: false });
    expect((await stored(adminOrg, "returns")).map((r) => r.line)).toEqual([3, 4]);

    const second = await add(admin, { document: "returns", text: V2 });
    expect(second.structuredContent).toMatchObject({ passages: 1, replaced: true });
    expect(await stored(adminOrg, "returns")).toEqual([{ line: 3, content: "Returns are accepted within 14 days." }]);
  });

  it("changes only the caller's company", async () => {
    await add(admin, { document: "scoped", text: V2 });
    expect(await stored(otherOrg, "scoped")).toEqual([]);
  });

  it("refuses a member with the admins-only tool error and stores nothing", async () => {
    const r = await add(member, { document: "member-doc", text: V2 });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe(ADMIN_ONLY_TEXT);
    expect(await stored(await orgIdOf(member.userId), "member-doc")).toEqual([]);
  });

  it("refuses a document that is too large and keeps the old version", async () => {
    const big = "# Big\n" + Array.from({ length: 600 }, (_, i) => `${i + 1}. ${"x".repeat(40)}`).join("\n");
    const r = await add(admin, { document: "returns", text: big });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/too large/);
    expect(await stored(adminOrg, "returns")).toHaveLength(1);
  });

  it("refuses text with no numbered rules and a company in the input", async () => {
    expect((await add(admin, { document: "plain", text: "just prose" })).isError).toBe(true);
    expect((await add(admin, { document: "x", text: V2, org_id: otherOrg })).isError).toBe(true);
  });

  it("is listed with destructive, non-read-only annotations", async () => {
    const { rpcReply } = await import("../helpers");
    const { result } = await rpcReply<{ tools: { name: string; annotations: Record<string, boolean> }[] }>(
      "tools/list", {}, undefined, admin.accessToken,
    );
    const tool = result!.tools.find((t) => t.name === "add_policy_document")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  });
});
