import { describe, expect, it } from "vitest";
import { MONTHLY_SALES_REVIEW_FILES } from "../src/skills/shared";
import { rpc } from "./helpers";

// The shared skill names tools by hand. If a tool is renamed or removed, the
// skill would send the model to a tool that is gone, so this test fails.

type Tool = { name: string };
type SkillList = { skills: { uri: string; frontmatter: { name: string } }[]; cacheScope: string };

// The same bundled files the server serves (the Workers runtime has no disk).
const skillFiles = Object.values(MONTHLY_SALES_REVIEW_FILES);

// Tools are named as "Call `tool_name`" in the steps.
const toolsNamedBy = (text: string) => [...text.matchAll(/\b[Cc]all `([a-z][a-z0-9_]*)`/g)].map((m) => m[1] as string);

describe("monthly-sales-review skill", () => {
  it("is served, with a private cache scope", async () => {
    const list = await rpc<SkillList>("skills/list", {});
    expect(list.skills.map((s) => s.frontmatter.name)).toContain("monthly-sales-review");
    expect(list.cacheScope).toBe("private");
  });

  it("only names tools the server still offers", async () => {
    const named = [...new Set(skillFiles.flatMap(toolsNamedBy))];
    // Guard against the pattern silently matching nothing.
    expect(named).toEqual(expect.arrayContaining(["get_company_settings", "get_sales_summary", "list_orders"]));

    const { tools } = await rpc<{ tools: Tool[] }>("tools/list", {});
    const offered = new Set(tools.map((t) => t.name));
    const missing = named.filter((n) => !offered.has(n));
    expect(missing, `skill names tools the server no longer offers: ${missing.join(", ")}`).toEqual([]);
  });
});
