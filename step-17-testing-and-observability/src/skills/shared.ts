import { type Skill, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import skillMd from "../../skills/monthly-sales-review/SKILL.md?raw";
import widgetsMd from "../../skills/monthly-sales-review/references/widgets.md?raw";

/** The skill's files, keyed by path under its folder. Versioned in skills/, next to the tools it names. */
export const MONTHLY_SALES_REVIEW_FILES: Record<string, string> = {
  "SKILL.md": skillMd,
  "references/widgets.md": widgetsMd,
};

export const MONTHLY_SALES_REVIEW_URI = "skill://stockroom/monthly-sales-review/SKILL.md";

/**
 * The shared skill. skillEntry() hashes every file, so the digests in the
 * manifest always match the bytes served. It holds no company data, so it is
 * the same for every company. Built once: the files are bundled with the code.
 */
let entry: Promise<Skill> | undefined;
export function monthlySalesReview(): Promise<Skill> {
  entry ??= skillEntry("stockroom/monthly-sales-review", MONTHLY_SALES_REVIEW_FILES);
  return entry;
}
