import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildImportMessages, parseImportCsv } from "../src/imports/csv";
import { type ImportMessage, ImportMessageSchema, MAX_CSV_BYTES, MAX_ROWS } from "../src/imports/schema";
import { asConnector } from "./db";
import { ADMIN_ONLY_TEXT, callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// bulk_import_orders: the producer side of the order-imports queue. The
// consumer has its own tests; here the queue's sendBatch is replaced with a
// spy, so each test sees exactly what the tool would have queued.

const testEnv = env as unknown as Env;
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const line = (n: number, orderNo = `PO-${n}`) => `${orderNo},2024-03-0${(n % 9) + 1},buyer@example.com,Cordless Drill 18V,${n},89.00`;
const csvOf = (lines: string[]) => [HEADER, ...lines].join("\n");

const ENVELOPE = { orgId: "org-a", userId: "user-a", requestId: "7b0c8e0e-9f43-4c58-9d55-0f3f1f0a2c11" };
const IMPORT_ID = "2f1d6f0a-52a5-4d0c-8a51-6f0c3f8f5b10";

describe("parseImportCsv checks the file's shape", () => {
  it("reads rows, numbering them from 1, with quoted commas, CRLF, a BOM and blank lines", () => {
    const parsed = parseImportCsv(`﻿${HEADER}\r\nPO-1,2024-03-01,a@example.com,"Hose, 20 m ""Pro""",2,21.50\r\n\r\n PO-2 ,2024-03-02,b@example.com,Drill,1,89\r\n`);
    expect(parsed).toEqual({
      ok: true,
      rows: [
        { rowNo: 1, orderNo: "PO-1", orderDate: "2024-03-01", customerEmail: "a@example.com", product: 'Hose, 20 m "Pro"', quantity: "2", unitPrice: "21.50" },
        { rowNo: 2, orderNo: "PO-2", orderDate: "2024-03-02", customerEmail: "b@example.com", product: "Drill", quantity: "1", unitPrice: "89" },
      ],
    });
  });

  it("leaves bad values for the consumer to report: only the shape is checked here", () => {
    const parsed = parseImportCsv(csvOf([",not-a-date,nobody,,minus one,free"]));
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["a wrong header", "order,date,customer,product,qty,price\nPO-1,2024-03-01,a@example.com,Drill,1,89", /first line of the file must be exactly these column names/],
    ["no rows", HEADER, /no orders/],
    ["an empty file", "\n\n", /first line of the file must be exactly these column names/],
    ["too many rows", csvOf(Array.from({ length: MAX_ROWS + 1 }, (_, i) => `P${i},2024-03-01,a@b.co,D,1,1`)), /takes up to 500/],
    ["a row with too few values", csvOf([line(1), "PO-2,2024-03-02,a@example.com,Drill,1"]), /Row 2 has 5 values/],
    ["an unquoted comma", csvOf(["PO-1,2024-03-01,a@example.com,Hose, 20 m,1,21"]), /Row 1 has 7 values/],
    ["an unclosed quote", csvOf(['PO-1,2024-03-01,a@example.com,"Drill,1,89']), /file can't be read/],
    ["a value that is too long", csvOf([`PO-1,2024-03-01,a@example.com,${"x".repeat(201)},1,89`]), /longer than 200/],
    ["too many bytes", csvOf([`PO-1,2024-03-01,a@example.com,${"é".repeat(MAX_CSV_BYTES / 2)},1,89`]), /limit is about 64 KB/],
  ])("refuses %s, saying what to fix", (_name, csv, message) => {
    const parsed = parseImportCsv(csv);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(message);
  });
});

describe("buildImportMessages cuts the rows into messages", () => {
  const rowsOf = (lines: string[]) => {
    const parsed = parseImportCsv(csvOf(lines));
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.rows;
  };

  it("sends at most 50 rows a message, every row once, each in the tenant envelope", () => {
    const rows = rowsOf(Array.from({ length: 120 }, (_, i) => line(i + 1)));
    const messages = buildImportMessages(ENVELOPE, IMPORT_ID, rows);

    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages.flatMap((m) => m.rows.map((r) => r.rowNo))).toEqual(rows.map((r) => r.rowNo));
    for (const message of messages) {
      expect(ImportMessageSchema.parse(message)).toMatchObject({ v: 1, tenant: ENVELOPE, importId: IMPORT_ID });
    }
  });

  it("keeps the lines of one order in one message, even when they are apart in the file", () => {
    // 49 single-line orders, then order BIG with 3 lines, one of them at the very end.
    const lines = [...Array.from({ length: 49 }, (_, i) => line(i + 1)), line(1, "BIG"), line(2, "BIG"), line(3), line(4, "BIG")];
    const messages = buildImportMessages(ENVELOPE, IMPORT_ID, rowsOf(lines));

    const holders = messages.filter((m) => m.rows.some((r) => r.orderNo === "BIG"));
    expect(holders).toHaveLength(1);
    expect(holders[0]!.rows.filter((r) => r.orderNo === "BIG").map((r) => r.rowNo)).toEqual([50, 51, 53]);
    expect(messages.every((m) => m.rows.length <= 50)).toBe(true);
  });

  it("gives an order with more than 50 lines a message of its own", () => {
    const lines = [line(1), ...Array.from({ length: 60 }, (_, i) => line(i + 1, "HUGE")), line(2)];
    const messages = buildImportMessages(ENVELOPE, IMPORT_ID, rowsOf(lines));
    expect(messages.map((m) => m.rows.length)).toEqual([1, 60, 1]);
  });
});

describe("bulk_import_orders through /mcp", () => {
  let admin: SignedInUser;
  let adminOrg: string;
  let member: SignedInUser;
  let memberOrg: string;
  let stranger: SignedInUser;
  let strangerOrg: string;

  type Result = {
    isError?: boolean;
    content: { text: string }[];
    structuredContent?: { import_id: string; total_rows: number; status: string };
  };
  type ImportRecord = { import_id: string; created_by: string; total_rows: number; status: string; status_reason: string | null };

  const importsOf = (org: string) =>
    asConnector(org, async (db) =>
      (
        await db.query<ImportRecord>(
          `SELECT import_id::text AS import_id, created_by, total_rows, status, status_reason FROM public.imports ORDER BY created_at`,
        )
      ).rows,
    );

  /** Replaces the queue's sendBatch, and returns the message bodies it was given. */
  const spyOnQueue = (fail = false) => {
    const sent: ImportMessage[] = [];
    const spy = vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
      if (fail) throw new Error("Too Many Requests");
      for (const m of messages) sent.push(m.body as ImportMessage);
      // The tool doesn't read the reply.
      return {} as QueueSendBatchResponse;
    });
    return { sent, spy };
  };

  beforeAll(async () => {
    admin = await signInWithOAuth("imports-admin@example.com");
    member = await signInWithOAuth("imports-member@example.com");
    stranger = await signInWithOAuth("imports-stranger@example.com");
    adminOrg = await orgIdOf(admin.userId);
    memberOrg = await orgIdOf(member.userId);
    strangerOrg = await orgIdOf(stranger.userId);
    // Demote one user to a plain member of their own company, as of their next call.
    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(member.userId).run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records the import, queues every row in the caller's envelope, and returns the import ID at once", async () => {
    const { sent, spy } = spyOnQueue();
    const csv = csvOf(Array.from({ length: 120 }, (_, i) => line(i + 1)));

    const result = (await callToolAs(admin.accessToken, "bulk_import_orders", { csv })) as Result;
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const { import_id: importId } = result.structuredContent!;
    expect(result.structuredContent).toEqual({ import_id: importId, total_rows: 120, status: "queued" });
    expect(result.content[0]!.text).toContain(`Import ${importId} started: 120 rows queued in 3 messages.`);

    // The import is recorded for this company and this user, read back under row-level security.
    expect(await importsOf(adminOrg)).toEqual([
      { import_id: importId, created_by: admin.userId, total_rows: 120, status: "queued", status_reason: null },
    ]);

    // One sendBatch, three valid messages, every row once.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(sent.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const message of sent) {
      const parsed = ImportMessageSchema.parse(message);
      expect(parsed.importId).toBe(importId);
      // The company and user come from the token, never from the input.
      expect(parsed.tenant).toMatchObject({ orgId: adminOrg, userId: admin.userId });
    }
    expect(sent.flatMap((m) => m.rows.map((r) => r.rowNo))).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));

    // No order is saved by the tool itself: that is the consumer's job.
    const orders = await asConnector(adminOrg, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders`)).rows[0]!.n);
    expect(orders).toBe(0);
  });

  it("keeps one company's import out of another company's sight", async () => {
    expect((await importsOf(adminOrg)).length).toBeGreaterThan(0);
    expect(await importsOf(strangerOrg)).toEqual([]);
    // With no company set at all, row-level security shows nothing.
    const none = await asConnector(null, async (db) => (await db.query(`SELECT 1 FROM public.imports`)).rowCount);
    expect(none).toBe(0);
  });

  it("refuses a member: nothing recorded, nothing queued", async () => {
    const { spy } = spyOnQueue();
    const result = (await callToolAs(member.accessToken, "bulk_import_orders", { csv: csvOf([line(1)]) })) as Result;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(ADMIN_ONLY_TEXT);
    expect(result.structuredContent).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    expect(await importsOf(memberOrg)).toEqual([]);
  });

  it("refuses a file with the wrong shape before recording or queuing anything", async () => {
    const { spy } = spyOnQueue();
    const before = (await importsOf(adminOrg)).length;

    const wrongHeader = (await callToolAs(admin.accessToken, "bulk_import_orders", { csv: "order,date\nPO-1,2024-03-01" })) as Result;
    expect(wrongHeader.isError).toBe(true);
    expect(wrongHeader.content[0]!.text).toContain(`first line of the file must be exactly these column names: ${HEADER}`);

    const shortRow = (await callToolAs(admin.accessToken, "bulk_import_orders", { csv: csvOf([line(1), "PO-2,2024-03-02"]) })) as Result;
    expect(shortRow.isError).toBe(true);
    expect(shortRow.content[0]!.text).toMatch(/Row 2 has 2 values.*Nothing was imported/);

    expect(spy).not.toHaveBeenCalled();
    expect((await importsOf(adminOrg)).length).toBe(before);
  });

  it("marks the import failed when the rows can't be queued, so it never looks like it is still running", async () => {
    spyOnQueue(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = (await importsOf(adminOrg)).map((i) => i.import_id);

    const result = (await callToolAs(admin.accessToken, "bulk_import_orders", { csv: csvOf([line(1)]) })) as Result;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("The import couldn't be started, so nothing will be imported. Try again in a moment.");

    const added = (await importsOf(adminOrg)).filter((i) => !before.includes(i.import_id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ status: "failed", status_reason: "The import could not be started. Please start it again.", total_rows: 1 });
  });
});
