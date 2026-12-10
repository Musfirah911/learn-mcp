import { describe, expect, it } from "vitest";
import { PolicyError, splitPolicy } from "../../src/search/split.ts";

// The tests run in workerd, which has no disk, so Vite reads the policy files at build time.
const files = (import.meta as unknown as {
  glob: (pattern: string, options: { query: string; import: string; eager: true }) => Record<string, string>;
}).glob("../../policies/*/*.md", { query: "?raw", import: "default", eager: true });

describe("splitPolicy", () => {
  it("makes one passage per numbered rule, using the file's real line numbers", () => {
    const doc = splitPolicy("discounts", "# Discount policy\nOwner: Sales\n\n1. First rule.\n2. Second rule.\n");
    expect(doc.title).toBe("Discount policy");
    expect(doc.passages).toEqual([{ line: 4, content: "First rule." }, { line: 5, content: "Second rule." }]);
  });
  it("refuses no rules, empty rules, bad names and oversize text", () => {
    expect(() => splitPolicy("x", "# T\njust prose")).toThrow(PolicyError);
    expect(() => splitPolicy("x", "1. ok\n2.\n")).toThrow(/line 2.*empty/);
    expect(() => splitPolicy("Bad Name", "1. ok")).toThrow(/not a valid document name/);
    expect(() => splitPolicy("x", "1. " + "a".repeat(21_000))).toThrow(/too large/);
  });
  it("splits every shipped policy, and the two companies' discount limits differ", () => {
    const entries = Object.entries(files);
    expect(entries.length).toBe(6);
    for (const [path, text] of entries) {
      expect(splitPolicy(path.split("/").pop()!.replace(/\.md$/, ""), text).passages.length).toBeGreaterThan(0);
    }
    const rule = (folder: string) => splitPolicy("discounts", files[`../../policies/${folder}/discounts.md`]!).passages[0]!.content;
    expect(rule("shared")).toContain("10%");
    expect(rule("enterprise")).toContain("5%");
  });
});
