import { afterEach, describe, expect, it, vi } from "vitest";
import { CREATE_UNCONFIRMED, PAGE_FAILED, VIEW_FAILED, logFailure, shownReason } from "../widgets/shared/errors.ts";

// The widgets' choice of what to show. No browser: this checks the function they all call, not the rendering.
const reply = (text: string) => ({ isError: true, content: [{ type: "text", text }] });

describe("what a widget shows when a call fails", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  afterEach(() => log.mockClear());

  it("shows the server's own plain reason", () => {
    const reason = "No order was created: the order date 2999-01-01 is in the future. Use today (2026-12-26) or an earlier date.";
    for (const general of [CREATE_UNCONFIRMED, PAGE_FAILED, VIEW_FAILED]) {
      expect(shownReason("test", reply(reason), general)).toBe(reason);
    }
    expect(log).not.toHaveBeenCalled();
  });

  it("shows the general sentence for an unknown error", () => {
    for (const general of [CREATE_UNCONFIRMED, PAGE_FAILED, VIEW_FAILED]) {
      expect(shownReason("test", reply("Input validation error: Invalid arguments for tool x: secret@example.com"), general)).toBe(general);
      expect(shownReason("test", reply(""), general)).toBe(general);
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret@example.com");
  });

  it("logs the name and code of a thrown error, never its message", () => {
    logFailure("test", Object.assign(new Error("Bearer abc123 for secret@example.com"), { code: -32000 }));
    expect(log).toHaveBeenCalledWith("stockroom widget failure", { where: "test", name: "Error", code: -32000 });
  });
});
