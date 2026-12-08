import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type ToolResult, orgIdOf, rpcReply } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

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
let aliceNoteId: string;

beforeAll(async () => {
  alice = await signInWithOAuth("alice@example.com");
  bob = await signInWithOAuth("bob@example.com");
  const created = await callAs(alice, "create_note", {
    title: "Alice's private supplier terms",
    body: "Net 30 with Lahore Packaging.",
    category: "supplier",
  });
  aliceNoteId = (created.structuredContent as { id: string }).id;
});

describe("one user can't reach another user's notes", () => {
  it("stores the note under Alice's company and user prefix", async () => {
    const key = `org:${await orgIdOf(alice.userId)}:user:${alice.userId}:note:${aliceNoteId}`;
    expect(await testEnv.NOTES.get(key)).not.toBeNull();
  });

  it("doesn't let Bob read Alice's note, even with its exact ID", async () => {
    const result = await callAs(bob, "get_note", { id: aliceNoteId });
    expect(result.isError).toBe(true);
    // The same answer as for a note that never existed: it reveals nothing.
    expect(result.content[0]?.text).toContain("No note has the ID");
    expect(result.content[0]?.text).not.toContain("Lahore");
  });

  it("doesn't show Alice's note in Bob's list or resources", async () => {
    const list = await callAs(bob, "list_notes");
    expect((list.structuredContent as { notes: unknown[] }).notes).toEqual([]);

    const { result } = await rpcReply<{ resources: { uri: string }[] }>("resources/list", {}, undefined, bob.accessToken);
    expect(result?.resources.map((r) => r.uri)).not.toContain(`note://${aliceNoteId}`);

    const read = await rpcReply("resources/read", { uri: `note://${aliceNoteId}` }, `note://${aliceNoteId}`, bob.accessToken);
    expect(read.error).toBeDefined();
  });

  it("doesn't let Bob delete Alice's note", async () => {
    const result = await callAs(bob, "delete_note", { id: aliceNoteId });
    expect(result.isError).toBe(true);

    // Still there for Alice.
    const stillThere = await callAs(alice, "get_note", { id: aliceNoteId });
    expect(stillThere.isError).toBeFalsy();
  });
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

describe("autocomplete never suggests another user's note IDs", () => {
  it("completes only the caller's own IDs", async () => {
    const complete = (user: SignedInUser) =>
      rpcReply<{ completion: { values: string[] } }>(
        "completion/complete",
        { ref: { type: "ref/resource", uri: "note://{id}" }, argument: { name: "id", value: "supplier_" } },
        undefined,
        user.accessToken,
      );

    expect((await complete(alice)).result?.completion.values).toContain(aliceNoteId);
    const bobs = await complete(bob);
    expect(bobs.result?.completion.values ?? []).not.toContain(aliceNoteId);
    expect(bobs.result?.completion.values ?? []).toEqual([]);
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

  it("still keeps notes per user inside one company", async () => {
    const read = await callAs(carol, "get_note", { id: aliceNoteId });
    expect(read.isError).toBe(true);
    expect(read.content[0]?.text).not.toContain("Lahore");

    const list = await callAs(carol, "list_notes");
    expect((list.structuredContent as { notes: unknown[] }).notes).toEqual([]);

    expect((await callAs(carol, "delete_note", { id: aliceNoteId })).isError).toBe(true);
    expect((await callAs(alice, "get_note", { id: aliceNoteId })).isError).toBeFalsy();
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
