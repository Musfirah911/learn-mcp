import type { TenantEnvelope } from "../tenant/keys";
import { isVisibleText } from "../tools/validation";
import { CSV_COLUMNS, type ImportMessage, type ImportRow, MAX_CELL, MAX_CSV_BYTES, MAX_ROWS, ROWS_PER_MESSAGE } from "./schema";

/**
 * Reading the CSV and cutting it into queue messages. Plain functions with no
 * I/O, so they are easy to test and cheap to run inside the tool call.
 */

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; error: string };

const HEADER = CSV_COLUMNS.join(",");

/**
 * Splits CSV text into records of cells. Handles the usual CSV rules: a cell
 * may be wrapped in double quotes, and inside quotes a comma or a line break
 * is part of the value and "" is one quote.
 */
function parseRecords(text: string): string[][] | { error: string } {
  const records: string[][] = [];
  let record: string[] = [];
  let value = "";
  let quoted = false;
  let i = 0;
  const endRecord = () => {
    record.push(value);
    value = "";
    // A line with nothing on it is skipped, not treated as a row.
    if (record.length > 1 || record[0]!.trim() !== "") records.push(record);
    record = [];
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"';
        i += 2;
      } else if (ch === '"') {
        quoted = false;
        i += 1;
      } else {
        value += ch;
        i += 1;
      }
    } else if (ch === '"' && value === "") {
      quoted = true;
      i += 1;
    } else if (ch === ",") {
      record.push(value);
      value = "";
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      endRecord();
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
    } else {
      value += ch;
      i += 1;
    }
  }
  if (quoted) return { error: "a quoted value is never closed" };
  if (value !== "" || record.length > 0) endRecord();
  return records;
}

/**
 * Checks the file's shape: size, header, row count, and that every row has
 * six cells of a sane length. It does not judge the values; the consumer does
 * that row by row. Every message says what to fix, because it goes to the model.
 */
export function parseImportCsv(csv: string): ParsedCsv {
  const bytes = new TextEncoder().encode(csv).length;
  if (bytes > MAX_CSV_BYTES) {
    return {
      ok: false,
      error: `The CSV is ${bytes} bytes; the limit is ${MAX_CSV_BYTES}. Split the file and import each part with its own call (each part needs the header).`,
    };
  }

  // Some spreadsheets put a byte-order mark before the first character.
  const records = parseRecords(csv.replace(/^﻿/, ""));
  if ("error" in records) {
    return { ok: false, error: `The CSV can't be read: ${records.error}. Check the double quotes and send it again.` };
  }

  const [header, ...data] = records;
  const found = header?.map((name) => name.trim().toLowerCase()).join(",");
  if (found !== HEADER) {
    return {
      ok: false,
      error: `The CSV's first line must be exactly this header: ${HEADER}. ${found ? `It was: ${found.slice(0, 200)}.` : "The CSV is empty."} Rename or reorder the columns and send it again.`,
    };
  }
  if (data.length === 0) {
    return { ok: false, error: "The CSV has a header but no rows. Add at least one order line under it." };
  }
  if (data.length > MAX_ROWS) {
    return {
      ok: false,
      error: `The CSV has ${data.length} rows; the limit is ${MAX_ROWS} per import. Split the file and import each part with its own call (each part needs the header).`,
    };
  }

  const rows: ImportRow[] = [];
  for (const [index, cells] of data.entries()) {
    const rowNo = index + 1;
    if (cells.length !== CSV_COLUMNS.length) {
      return {
        ok: false,
        error: `Row ${rowNo} has ${cells.length} values; every row needs ${CSV_COLUMNS.length} (${HEADER}). A value that contains a comma must be wrapped in double quotes. Nothing was imported.`,
      };
    }
    const [orderNo, orderDate, customerEmail, product, quantity, unitPrice] = cells.map((c) => c.trim()) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (cells.some((c) => c.trim().length > MAX_CELL)) {
      return { ok: false, error: `Row ${rowNo} has a value longer than ${MAX_CELL} characters. Shorten it and send the CSV again. Nothing was imported.` };
    }
    // No value here is ever more than one line of plain text. A line break inside quotes, a NUL byte or an
    // invisible character is not a mistake worth importing: it is how text is made to look like something else.
    if (cells.some((c) => !isVisibleText(c.trim()))) {
      return {
        ok: false,
        error: `Row ${rowNo} has a value with a line break, control character or invisible character in it. Remove it and send the CSV again. Nothing was imported.`,
      };
    }
    rows.push({ rowNo, orderNo, orderDate, customerEmail, product, quantity, unitPrice });
  }
  return { ok: true, rows };
}

/**
 * Cuts the rows into queue messages of up to 50, each in the tenant envelope.
 *
 * Lines of the same order stay in the same message, so one consumer
 * transaction sees the whole order: two messages are never both trying to
 * create the same order at once. (An order with more than 50 lines gets a
 * message of its own.)
 */
export function buildImportMessages(tenant: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  // Group by order number, keeping the file's order. A row with no order
  // number will fail in the consumer; it is its own group.
  const groups = new Map<string, ImportRow[]>();
  for (const row of rows) {
    const key = row.orderNo === "" ? `row:${row.rowNo}` : `order:${row.orderNo}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const group of groups.values()) {
    if (current.length > 0 && current.length + group.length > ROWS_PER_MESSAGE) {
      batches.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) batches.push(current);

  return batches.map((batch) => ({ v: 1 as const, tenant, importId, rows: batch }));
}
