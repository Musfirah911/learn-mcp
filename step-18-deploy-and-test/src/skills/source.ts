import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { env } from "cloudflare:workers";
import { getCompanyPlaybook } from "../company/playbook";
import { errorCode } from "../db/client";
import { requireTenant } from "../tenant/context";
import { COMPANY_PLAYBOOK_URI, companyPlaybookEntry } from "./playbook";
import { MONTHLY_SALES_REVIEW_FILES, MONTHLY_SALES_REVIEW_URI, monthlySalesReview } from "./shared";
import { safeConsole } from "../observability";

const FILE_PREFIX = "skill://stockroom/monthly-sales-review/";
const PLAYBOOK_FILE_PREFIX = "skill://stockroom/company-playbook/";

export const SKILLS_FAILED = "Something went wrong while loading your company's skills. Nothing was changed. Please try again in a moment.";

/** A storage failure here would reach the client with its raw message (SECURITY.md R8): answer in plain words, log a code. */
async function plainly<T>(method: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    safeConsole.error(JSON.stringify({ event: "skills_request_failed", method, code: errorCode(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, SKILLS_FAILED);
  }
}

/**
 * Which skills this caller may see. requireTenant throws for a request with no
 * verified company, so an unauthenticated call sees nothing (fails closed).
 * Every signed-in company gets the shared skill. The company-playbook skill has
 * the same URI for everyone, but its content is built from the caller's own row,
 * chosen from the tenant, never from the URI. A company with no playbook has no
 * such skill: it is not listed, and get and read answer "unknown" (-32602).
 */
export const skillSource: SkillSource = {
  async list(_params, ctx) {
    const tenant = requireTenant(ctx);
    return plainly("skills/list", async () => {
      const playbook = await getCompanyPlaybook(env, tenant);
      const skills = [await monthlySalesReview()];
      if (playbook) skills.push((await companyPlaybookEntry(playbook)).skill);
      return { skills };
    });
  },
  async get(uri, ctx) {
    const tenant = requireTenant(ctx);
    if (uri === MONTHLY_SALES_REVIEW_URI) return monthlySalesReview();
    if (uri !== COMPANY_PLAYBOOK_URI) return undefined;
    return plainly("skills/get", async () => {
      const playbook = await getCompanyPlaybook(env, tenant);
      return playbook ? (await companyPlaybookEntry(playbook)).skill : undefined;
    });
  },
  async read(uri, ctx) {
    const tenant = requireTenant(ctx);
    if (uri.startsWith(FILE_PREFIX)) {
      const text = MONTHLY_SALES_REVIEW_FILES[uri.slice(FILE_PREFIX.length)];
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    }
    if (uri.startsWith(PLAYBOOK_FILE_PREFIX) && uri === COMPANY_PLAYBOOK_URI) {
      return plainly("skills/read", async () => {
        const playbook = await getCompanyPlaybook(env, tenant);
        return playbook ? { text: (await companyPlaybookEntry(playbook)).text, mimeType: "text/markdown" } : undefined;
      });
    }
    return undefined;
  },
};
