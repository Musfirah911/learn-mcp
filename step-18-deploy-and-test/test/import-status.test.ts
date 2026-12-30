import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { type QueueMessage, handleImportBatch } from "../src/imports/consumer";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../src/imports/schema";
import { withOwnerDb } from "./db";
import { callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// get_import_status through /mcp. Imports are started with the real tool and
// their messages delivered to the real consumer by the test, one at a time,
// so the status can be read before, during and after.

const testEnv = env as unknown as Env;
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const AL_NOOR = "accounts@alnoortraders.example";
const DRILL = "Cordless Drill 18V";

type Status = {
  import_id: string;
  started_at: string;
  state: string;
  finished: boolean;
  reason: string | null;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_waiting: number;
  failures: { row: number; order_no: string | null; reason: string }[];
  failures_not_shown: number;
};
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: Status };

const statusOf = async (user: SignedInUser, args: Record<string, unknown> = {}) =>
  (await callToolAs(user.accessToken, "get_import_status", args)) as Result;

const deliver = async (bodies: unknown[], queue = IMPORT_QUEUE) => {
  const messages: QueueMessage[] = bodies.map((body) => ({ body, ack: () => {}, retry: () => {} }));
  await handleImportBatch({ queue, messages }, testEnv);
};

async function startImport(user: SignedInUser, lines: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
  const messages: ImportMessage[] = [];
  vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (sent) => {
    for (const m of sent) messages.push(m.body as ImportMessage);
    return {} as QueueSendBatchResponse;
  });
  const result = await callToolAs(user.accessToken, "bulk_import_orders", { csv: [HEADER, ...lines].join("\n") });
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return { importId: (result.structuredContent as { import_id: string }).import_id, messages };
}

const good = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `IMP-${prefix}-${String(i + 1).padStart(3, "0")},2024-03-05,${AL_NOOR},${DRILL},1,80.00`);
const bad = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `IMP-${prefix}-BAD-${i + 1},2024-03-05,${AL_NOOR},No Such Product ${i + 1},1,1.00`);

let owner: SignedInUser;
let colleague: SignedInUser;
let outsider: SignedInUser;

beforeAll(async () => {
  owner = await signInWithOAuth("status-owner@example.com");
  colleague = await signInWithOAuth("status-colleague@example.com");
  outsider = await signInWithOAuth("status-outsider@example.com");
  const ownerOrg = await orgIdOf(owner.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, ownerOrg)).toMatchObject({ copied: true }));
  // The colleague is another admin of the owner's company; the outsider keeps their own.
  await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "organizationId" = ? WHERE "userId" = ?`).bind(ownerOrg, colleague.userId).run();
  colleague = await signInWithOAuth("status-colleague@example.com");
  expect(await orgIdOf(colleague.userId)).toBe(ownerOrg);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NO_IMPORT = "You haven't imported any orders yet, so there is nothing to check. When you have a CSV file of orders, I can import it for you.";

describe("get_import_status", () => {
  it("says so when the user has started no import", async () => {
    const result = await statusOf(owner);
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toBe(NO_IMPORT);
    expect(result.structuredContent).toMatchObject({ state: "none", finished: true, import_id: null, total_rows: 0 });
  });

  it("follows an import from running to finished, and keeps the list of failures short", async () => {
    // 60 good rows and 15 bad ones: two messages (50 and 25 rows).
    const { importId, messages } = await startImport(owner, [...good("S", 60), ...bad("S", 15)]);
    expect(messages).toHaveLength(2);

    // Nothing delivered yet.
    const queued = (await statusOf(owner, { import_id: importId })).structuredContent!;
    expect(queued).toMatchObject({
      import_id: importId, state: "running", finished: false, reason: null,
      total_rows: 75, rows_done: 0, rows_failed: 0, rows_waiting: 75, failures: [], failures_not_shown: 0,
    });
    expect(queued.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    // Half way.
    await deliver([messages[0]]);
    const half = await statusOf(owner, { import_id: importId });
    expect(half.structuredContent).toMatchObject({ state: "running", finished: false, rows_done: 50, rows_failed: 0, rows_waiting: 25 });
    expect(half.content[0]!.text).toContain("is still running: 50 of 75 rows imported, 0 failed, 25 waiting.");

    // Done: 15 rows failed, 10 listed, 5 counted.
    await deliver([messages[1]]);
    const done = await statusOf(owner, { import_id: importId });
    const status = done.structuredContent!;
    expect(status).toMatchObject({
      state: "finished", finished: true, total_rows: 75, rows_done: 60, rows_failed: 15, rows_waiting: 0, failures_not_shown: 5,
    });
    expect(status.failures).toHaveLength(10);
    expect(status.failures[0]).toEqual({
      row: 61,
      order_no: "IMP-S-BAD-1",
      reason: 'No product named "No Such Product 1" was found. Use the exact catalog name.',
    });
    expect(status.failures.map((f) => f.row)).toEqual(Array.from({ length: 10 }, (_, i) => 61 + i));
    const text = done.content[0]!.text;
    expect(text).toContain(`Import ${importId} is finished: 60 of 75 rows imported, 15 failed.`);
    // The reason is the server's own sentence; the cells it echoes were quoted when it was written (src/imports/rows.ts).
    expect(text).toContain('- Row 61 ("IMP-S-BAD-1"): No product named');
    expect(text).toContain("- ...and 5 more failed rows not listed here.");
    // Small enough for a model's context, however many rows failed.
    expect(JSON.stringify(done).length).toBeLessThan(5000);

    // With no import_id, the user's most recent import.
    expect((await statusOf(owner)).structuredContent!.import_id).toBe(importId);
  });

  it("shows an import only to the user who started it", async () => {
    const { importId } = await startImport(owner, good("P", 1));

    // A colleague in the same company, and a user of another company, get the same answer as for an ID that doesn't exist.
    const unknownId = "11111111-2222-4333-8444-555555555555";
    const notFound = (_id: string) =>
      "We couldn't find that import among the ones you started. Check the ID, or ask without one to see your most recent import.";
    for (const who of [colleague, outsider]) {
      const theirs = await statusOf(who, { import_id: importId });
      expect(theirs.isError).toBe(true);
      expect(theirs.structuredContent).toBeUndefined();
      expect(theirs.content[0]!.text).toBe(notFound(importId));
      expect((await statusOf(who, { import_id: unknownId })).content[0]!.text).toBe(notFound(unknownId));
      // "My most recent import" is never someone else's.
      expect((await statusOf(who)).content[0]!.text).toBe(NO_IMPORT);
    }
    expect((await statusOf(owner, { import_id: importId })).structuredContent!.import_id).toBe(importId);
  });

  it("refuses an import_id that isn't an ID", async () => {
    const { error } = await (async () => {
      try {
        const result = await statusOf(owner, { import_id: "latest" });
        return { error: result.isError ? result.content[0]!.text : "" };
      } catch (thrown) {
        return { error: String(thrown) };
      }
    })();
    expect(error).toMatch(/That isn't an import ID we recognise\. Use the one bulk_import_orders gave you/);
  });

  it("reports a finished import when its last message died, and a refused one with the reason", async () => {
    // The second message ran out of retries: the dead-letter consumer fails its rows.
    const dead = await startImport(owner, good("L", 60));
    await deliver([dead.messages[0]]);
    await deliver([dead.messages[1]], IMPORT_DLQ);
    const afterDead = (await statusOf(owner, { import_id: dead.importId })).structuredContent!;
    expect(afterDead).toMatchObject({ state: "finished", finished: true, rows_done: 50, rows_failed: 10, rows_waiting: 0 });
    expect(afterDead.failures[0]!.reason).toMatch(/could not be imported after several tries/);

    // The starter is demoted before the second message: refused, and finished, with rows left unprocessed.
    const refused = await startImport(owner, good("F", 60));
    await deliver([refused.messages[0]]);
    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(owner.userId).run();
    await deliver([refused.messages[1]]);
    const result = await statusOf(owner, { import_id: refused.importId });
    expect(result.structuredContent).toMatchObject({ state: "refused", finished: true, rows_done: 50, rows_failed: 0, rows_waiting: 10 });
    expect(result.structuredContent!.reason).toMatch(/no longer an admin of the company/);
    expect(result.content[0]!.text).toContain("was refused: Stopped: the user who started this import is no longer an admin");
  }, 300_000);
});
