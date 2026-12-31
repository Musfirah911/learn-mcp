// Staging's sign-in pool closes its idle connections itself. That must not be logged as a database error.
import { describe, expect, inject, it, vi } from "vitest";
import { signInDatabase } from "../src/db/client";

describe("the staging sign-in pool", () => {
  it("logs no db_error when it closes idle connections", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));
    const { pool, drain } = signInDatabase(inject("signInDatabaseUrl"));
    const query = () => (pool as { query(sql: string): Promise<unknown> }).query("SELECT 1");
    await Promise.all([query(), query()]);
    await drain();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    spy.mockRestore();
    expect(lines.filter((line) => line.includes("db_error"))).toEqual([]);
  });

  it("still logs a connection that breaks while open", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));
    const { pool, drain } = signInDatabase(inject("signInDatabaseUrl"));
    const client = await (pool as { connect(): Promise<{ emit(event: string, error: Error): void; release(): void }> }).connect();
    client.release();
    client.emit("error", Object.assign(new Error("lost"), { code: "ECONNRESET" }));
    await drain();
    spy.mockRestore();
    expect(lines).toEqual(['{"event":"db_error","code":"ECONNRESET"}']);
  });
});
