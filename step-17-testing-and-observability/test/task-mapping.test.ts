import { describe, expect, it } from "vitest";
import { CHECK_ANSWER_STEP, CONFIRM_STEP, STOPPED_UNEXPECTEDLY } from "../src/reports/schema";
import type { ReportView } from "../src/reports/store";
import { UNTRUSTED_FIELD, UNTRUSTED_NOTICE } from "../src/tools/untrusted";
import {
  CANCELLED,
  POLL_WHILE_ASKING_MS,
  POLL_WHILE_BUILDING_MS,
  POLL_WHILE_WAITING_MS,
  confirmationKey,
  isOpen,
  loadOwnedReport,
  taskFields,
  taskState,
  waitingForAnswer,
} from "../src/reports/tasks";

// The task status a client sees for every combination of the report's row and
// the Workflow instance's status. Pure: no Workflow, no database.

const base: ReportView = {
  reportId: "8f0c3b52-2d4e-4f7a-9a51-0e6f4c1d2b3a",
  createdBy: "user-1",
  year: 2025,
  endYear: null,
  status: "running",
  currentStep: "load-2025-03",
  statusReason: null,
  summary: null,
  approvedBy: null,
  startedAt: "2026-12-15T10:00:00Z",
  publishedAt: null,
};

const summary = {
  year: 2025,
  totals: { orders: 3, units: 7, revenue: 120.5 },
  by_month: [{ month: "2025-01", orders: 3, units: 7, revenue: 120.5 }],
  top_products: [{ name: "Widget", orders: 3, units: 7, revenue: 120.5 }],
  top_customers: [{ name: "Acme", orders: 3, units: 7, revenue: 120.5 }],
  note: null,
};

const report = (over: Partial<ReportView>): ReportView => ({ ...base, ...over });

/** No status code, step name or raw error may reach a person. */
const plain = (text: string) => {
  expect(text).not.toMatch(/load-\d{4}-\d{2}|refused|awaiting_approval|errored|terminated|Error:/);
};

describe("a run still being built", () => {
  it.each(["queued", "running", "waiting", "paused", null] as const)("is working while the instance is %s, with the stage in words", (instance) => {
    const state = taskState(report({}), instance);
    expect(state).toEqual({ status: "working", statusMessage: "Gathering the figures for March 2025.", pollIntervalMs: POLL_WHILE_BUILDING_MS });
    plain(state.statusMessage);
  });

  it("is working, and asks less often, while it waits for an admin's approval", () => {
    const state = taskState(report({ status: "awaiting_approval", currentStep: "wait-for-approval", summary }), "waiting");
    expect(state).toMatchObject({ status: "working", pollIntervalMs: POLL_WHILE_WAITING_MS });
    expect(state.statusMessage).toMatch(/waiting for a company admin to approve it/);
  });
});

describe("a finished run", () => {
  it("is completed when published, with the figures as the result", () => {
    const state = taskState(report({ status: "published", summary, publishedAt: "2026-12-15T11:00:00Z" }), "complete");
    expect(state.status).toBe("completed");
    if (state.status !== "completed") return;
    expect(state.result.structuredContent).toEqual({
      report_id: base.reportId,
      year: 2025,
      published_at: "2026-12-15T11:00:00Z",
      summary,
      // The names in the summary were typed by outsiders: the result says so (SECURITY.md R3).
      [UNTRUSTED_FIELD]: UNTRUSTED_NOTICE,
    });
    expect(state.result.content[0]).toMatchObject({ type: "text" });
    expect(state.result.content.at(-1)).toEqual({ type: "text", text: UNTRUSTED_NOTICE });
  });

  it("is cancelled, never refused, when the row was stored as refused (how a cancel is recorded)", () => {
    const reason = "You cancelled this report, so nothing was built or published.";
    for (const instance of ["complete", "terminated", null] as const) {
      expect(taskState(report({ status: "refused", statusReason: reason }), instance)).toEqual({ status: "cancelled", statusMessage: reason });
    }
  });

  it("is cancelled when nobody approved it in time", () => {
    const reason = "Nobody approved the report within 3 days, so it was not published.";
    expect(taskState(report({ status: "expired", statusReason: reason }), "complete")).toEqual({ status: "cancelled", statusMessage: reason });
  });

  it("is cancelled when the instance was terminated, even before the row says so", () => {
    expect(taskState(report({}), "terminated")).toEqual({ status: "cancelled", statusMessage: CANCELLED });
  });
});

describe("a run that broke", () => {
  it("is failed with the row's plain reason when a step ran out of retries (instance errored)", () => {
    const reason = "While gathering the figures for March 2025, the report kept running into a problem, so it was not finished.";
    const state = taskState(report({ status: "failed", statusReason: reason }), "errored");
    expect(state).toEqual({ status: "failed", statusMessage: reason, error: { code: -32603, message: reason } });
  });

  it.each(["errored", "complete"] as const)("is failed with a plain reason when the instance is %s but the row says it is still going", (instance) => {
    const state = taskState(report({}), instance);
    expect(state).toMatchObject({ status: "failed", statusMessage: STOPPED_UNEXPECTEDLY });
    plain(state.statusMessage);
  });

  it("is failed with a plain reason when it failed without recording why", () => {
    expect(taskState(report({ status: "failed" }), null)).toMatchObject({ status: "failed", statusMessage: STOPPED_UNEXPECTEDLY });
  });
});

describe("a report over several years, asking before it builds", () => {
  const asking = report({ year: 2023, endYear: 2025, currentStep: CONFIRM_STEP });

  it("is input_required while the run waits, with one form that states the size and asks yes or no", () => {
    const state = taskState(asking, "waiting", 12400);
    expect(state.status).toBe("input_required");
    if (state.status !== "input_required") return;
    expect(state.pollIntervalMs).toBe(POLL_WHILE_ASKING_MS);
    plain(state.statusMessage);

    const [key, ...others] = Object.keys(state.inputRequests);
    expect(others).toEqual([]);
    expect(key).toBe(confirmationKey(asking.reportId));
    const request = state.inputRequests[key!]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain("2023 to 2025");
    expect(request.params.message).toContain("12,400 orders");
    expect(request.params.requestedSchema).toMatchObject({ properties: { confirm: { type: "boolean" } }, required: ["confirm"] });
    plain(request.params.message);
  });

  it("still asks, without a number, when the orders couldn't be counted", () => {
    const state = taskState(asking, "waiting", null);
    expect(state.status).toBe("input_required");
    if (state.status !== "input_required") return;
    expect(state.inputRequests[confirmationKey(asking.reportId)]!.params.message).toContain("a large number of orders");
  });

  it.each(["running", "waiting", null] as const)("asks the same way whatever the instance says (%s): only the row decides", (instance) => {
    expect(taskState(asking, instance, 5).status).toBe("input_required");
  });

  it("is working, and no longer asking, once an answer has been taken and is being checked", () => {
    const answered = report({ ...asking, currentStep: CHECK_ANSWER_STEP });
    const state = taskState(answered, "running", 5);
    expect(state).toEqual({ status: "working", statusMessage: "Checking your confirmation.", pollIntervalMs: POLL_WHILE_BUILDING_MS });
    expect(waitingForAnswer(answered)).toBe(false);
  });

  it("is only waiting for an answer while the row is running at the question", () => {
    expect(waitingForAnswer(asking)).toBe(true);
    expect(waitingForAnswer(report({ currentStep: "load-2025-03" }))).toBe(false);
    expect(waitingForAnswer(report({ status: "refused", currentStep: CONFIRM_STEP }))).toBe(false);
    expect(waitingForAnswer(report({ status: "awaiting_approval", currentStep: CONFIRM_STEP }))).toBe(false);
  });

  it("is failed, not asking, when the instance errored while the row still showed the question", () => {
    expect(taskState(asking, "errored")).toMatchObject({ status: "failed", statusMessage: STOPPED_UNEXPECTEDLY });
  });

  it.each([
    ["declined", "You chose not to build this report, so nothing was built."],
    ["starter removed", "The report was cancelled because the person who started it is no longer a member of the company. Nothing was built."],
    ["nobody answered", "Nobody confirmed the report within a day, so it was not built. Start a new report if it is still needed."],
  ])("is cancelled with the plain reason when %s", (_why, reason) => {
    for (const row of ["refused", "expired"] as const) {
      expect(taskState(report({ ...asking, status: row, statusReason: reason }), "complete")).toEqual({ status: "cancelled", statusMessage: reason });
    }
    plain(reason);
  });

  it("is completed with a result that names the years", () => {
    const done = report({ ...asking, status: "published", summary: { ...summary, year: 2023, end_year: 2025 }, publishedAt: "2026-12-15T11:00:00Z" });
    const state = taskState(done, "complete");
    expect(state.status).toBe("completed");
    if (state.status !== "completed") return;
    expect(state.result.structuredContent).toMatchObject({ year: 2023, end_year: 2025 });
    expect(state.result.content[0]).toMatchObject({ text: expect.stringContaining("2023 to 2025") });
  });
});

describe("who may do what with a task", () => {
  it("knows which rows are still open", () => {
    expect(isOpen(report({ status: "running" }))).toBe(true);
    expect(isOpen(report({ status: "awaiting_approval" }))).toBe(true);
    for (const status of ["published", "refused", "failed", "expired"] as const) expect(isOpen(report({ status }))).toBe(false);
  });

  it("looks nothing up for an ID that isn't a UUID, whoever asks", async () => {
    // No database or Workflow is reachable here: a malformed ID must be refused before either.
    const nobody = {} as never;
    for (const access of ["manage", "answer"] as const) {
      expect(await loadOwnedReport(nobody, nobody, "not-a-task-id", access)).toBeNull();
    }
  });
});

describe("the fields every task carries", () => {
  const now = new Date("2026-12-15T12:00:00Z");

  it("uses the report ID as the task ID, never expires, and dates an open task now", () => {
    const fields = taskFields(base, taskState(base, "running"), now);
    expect(fields).toMatchObject({ taskId: base.reportId, createdAt: base.startedAt, lastUpdatedAt: now.toISOString(), ttlMs: null });
  });

  it("dates a finished task when it was published", () => {
    const done = report({ status: "published", summary, publishedAt: "2026-12-15T11:00:00Z" });
    expect(taskFields(done, taskState(done, "complete"), now).lastUpdatedAt).toBe("2026-12-15T11:00:00Z");
  });
});
