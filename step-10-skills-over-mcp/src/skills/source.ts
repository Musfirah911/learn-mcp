import type { SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { requireTenant } from "../tenant/context";
import { MONTHLY_SALES_REVIEW_FILES, MONTHLY_SALES_REVIEW_URI, monthlySalesReview } from "./shared";

const FILE_PREFIX = "skill://stockroom/monthly-sales-review/";

/**
 * Which skills this caller may see. requireTenant throws for a request with no
 * verified company, so an unauthenticated call sees nothing (fails closed).
 * Today every signed-in company gets the one shared skill; a per-company skill
 * would be chosen here from the tenant, never from the URI.
 */
export const skillSource: SkillSource = {
  async list(_params, ctx) {
    requireTenant(ctx);
    return { skills: [await monthlySalesReview()] };
  },
  async get(uri, ctx) {
    requireTenant(ctx);
    return uri === MONTHLY_SALES_REVIEW_URI ? monthlySalesReview() : undefined;
  },
  async read(uri, ctx) {
    requireTenant(ctx);
    if (!uri.startsWith(FILE_PREFIX)) return undefined;
    const text = MONTHLY_SALES_REVIEW_FILES[uri.slice(FILE_PREFIX.length)];
    return text === undefined ? undefined : { text, mimeType: "text/markdown" };
  },
};
