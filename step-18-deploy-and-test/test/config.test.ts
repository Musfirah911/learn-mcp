// The three modes of cloudflare.config.ts and the release gate's rules. No database.
import { describe, expect, it } from "vitest";
import config from "../cloudflare.config";
import { type Definitions, GATE_CASES, type ManualRecord, manualProblems, sameDefinitions } from "../evals/gate-rules";
import tools from "../evals/tools.json";
import { IMPORT_DLQ, IMPORT_QUEUE, STAGING_IMPORT_DLQ, isDeadLetterQueue } from "../src/imports/schema";

type Built = {
  worker: {
    name: string;
    compatibilityDate: string;
    env: Record<string, { id?: string; name?: string }>;
    triggers: { name: string; maxRetries?: number; deadLetterQueue?: string }[];
  };
};
const build = (mode: string | undefined) => (config as unknown as (ctx: { mode: string | undefined }) => Built)({ mode }).worker;
const ids = (mode: string) => Object.values(build(mode).env).flatMap((b) => (b.id && !/^[0-]+$/.test(b.id) ? [b.id] : []));
const queues = (mode: string) => build(mode).triggers.map((t) => t.name);

describe("cloudflare.config.ts modes", () => {
  it("refuses a missing or unknown mode", () => {
    expect(() => build(undefined)).toThrow(/Unknown mode/);
    expect(() => build("prod")).toThrow(/Unknown mode/);
  });

  it("names the two deployed Workers and keeps step 17's compatibility date", () => {
    expect(build("production").name).toBe("learn-mcp-step-18");
    expect(build("staging").name).toBe("learn-mcp-step-18-staging");
    expect(build("staging").compatibilityDate).toBe("2026-12-26");
  });

  it("gives staging no D1, no Hyperdrive and nothing of production's", () => {
    const env = build("staging").env;
    for (const name of ["AUTH_DB", "HYPERDRIVE", "HYPERDRIVE_ENTERPRISE_1"]) expect(env[name]).toBeUndefined();
    for (const name of ["AUTH_DATABASE_URL", "STAGING_DATABASE_URL", "STAGING_DATABASE_URL_ENTERPRISE_1"]) expect(env[name]).toBeDefined();
    expect(ids("staging").filter((id) => ids("production").includes(id))).toEqual([]);
    expect(queues("staging").filter((name) => queues("production").includes(name))).toEqual([]);
    expect(env.SALES_REPORT!.name).not.toBe(build("production").env.SALES_REPORT!.name);
  });

  it("gives production no staging secrets", () => {
    for (const name of ["AUTH_DATABASE_URL", "STAGING_DATABASE_URL", "STAGING_DATABASE_URL_ENTERPRISE_1"]) {
      expect(build("production").env[name]).toBeUndefined();
    }
    expect(build("production").env.AUTH_DB).toBeDefined();
    expect(build("production").env.SIGN_IN_STORE).toMatchObject({ value: "d1" });
    expect(build("staging").env.SIGN_IN_STORE).toMatchObject({ value: "postgres" });
  });

  it("uses no real resource ID in local modes", () => {
    expect(ids("development")).toEqual([]);
    expect(ids("test")).toEqual([]);
  });

  it.each([
    ["production", IMPORT_QUEUE, IMPORT_DLQ],
    ["test", IMPORT_QUEUE, IMPORT_DLQ],
    ["staging", "learn-mcp-step-18-staging-order-imports", STAGING_IMPORT_DLQ],
  ])("wires the dead-letter queue up in %s", (mode, main, dead) => {
    const consumer = (name: string) => build(mode).triggers.find((t) => t.name === name);
    expect(consumer(main)).toMatchObject({ maxRetries: 3, deadLetterQueue: dead });
    expect(consumer(dead)).toBeDefined();
    expect(isDeadLetterQueue(dead)).toBe(true);
    expect(isDeadLetterQueue(main)).toBe(false);
  });
});

describe("the manual release gate", () => {
  const all = [...GATE_CASES, "E02"];
  const record = (results: ManualRecord["results"]): ManualRecord => ({ date: "2026-12-29", app: "Claude", commit: "abc1234", results });
  const passing = GATE_CASES.map((id) => ({ id, pass: true }));

  it("accepts the ten prompts only while the tools match step 17", () => {
    expect(manualProblems(record(passing), all, true)).toEqual([]);
    expect(manualProblems(record(passing), all, false)).toEqual(["E02 was not run"]);
  });

  it("asks for all 30 when a description or a schema changes", () => {
    const before = tools as unknown as Definitions;
    type Editable = { name: string; description: string; inputSchema: Record<string, unknown>; outputSchema: Record<string, unknown> };
    expect(sameDefinitions(before, { ...before, tools: [...before.tools].reverse() })).toBe(true);
    for (const edit of [
      (t: Editable) => (t.description += " "),
      (t: Editable) => (t.inputSchema.maxProperties = 0),
      (t: Editable) => (t.outputSchema.required = []),
    ]) {
      const after = structuredClone(before);
      edit(after.tools.find((t) => t.name === "list_company_members") as Editable);
      const same = sameDefinitions(before, after);
      expect(same).toBe(false);
      expect(manualProblems(record(passing), all, same)).toEqual(["E02 was not run"]);
    }
  });

  it("blocks a failed or missing prompt, and the untouched example", () => {
    expect(manualProblems(record([...passing, { id: "E02", pass: false }]), all, true)).toEqual(["E02 failed"]);
    expect(manualProblems(record(passing.slice(1)), all, true)).toEqual(["E01 was not run"]);
    expect(manualProblems({ date: "YYYY-MM-DD", app: "", commit: "?", results: [] }, all, true).length).toBeGreaterThan(3);
  });
});
