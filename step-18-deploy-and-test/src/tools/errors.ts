import { errorCode } from "../db/client";
import { tagFailure, safeConsole } from "../observability";

/**
 * Tool errors the model can act on.
 *
 * The SDK already turns a thrown error into an isError result, but it passes the
 * raw message through: a storage outage or a Zod dump reaches the model as noise
 * with no next step. So every expected failure returns one of these instead,
 * worded as "what went wrong, then what to do next".
 */
export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * What a member gets from a tool only a company admin may use (SECURITY.md
 * section 7, "403: admins only"). One sentence for every such tool, so a member
 * hears the same words wherever they are refused. It is a tool error result,
 * like every other expected refusal here, so the model can read it and tell
 * the user what to do next.
 */
export const ADMIN_ONLY_MESSAGE = "Only a company admin can do this, and you are a member. Nothing was changed. Ask an admin in your company.";

export function adminOnlyError() {
  return tagFailure(toolError(ADMIN_ONLY_MESSAGE), "refused", "not_admin");
}

/**
 * For a storage failure (the database unreachable, a timeout, a failed query):
 * logs the real error for us (Workers observability keeps it) and gives the
 * model a short, safe message with what to do, instead of the internal error
 * text, which could reveal table names or SQL.
 */
export function storageError(tool: string, error: unknown, nextStep: string) {
  // Log what tells us which check failed (the SQLSTATE code, the table and the
  // constraint), never the error's message or detail: Postgres puts row values
  // there ("Key (org_id, email)=(...) already exists"), and logs are not a
  // place for a company's rows (book lesson 19.10).
  const { table, constraint } = (typeof error === "object" && error !== null ? error : {}) as {
    table?: unknown;
    constraint?: unknown;
  };
  safeConsole.error(
    JSON.stringify({
      tool,
      event: "storage_error",
      code: errorCode(error),
      ...(typeof table === "string" ? { table } : {}),
      ...(typeof constraint === "string" ? { constraint } : {}),
    }),
  );
  // Plain words only: no tool name, no database term. `tool` is for the log line above.
  const reply = toolError(`Something went wrong while reading or saving your company's data, so this didn't finish. ${nextStep}`);
  return tagFailure(reply, "error", "storage");
}

/**
 * For anything a tool throws that nobody planned for (SECURITY.md R8). The SDK would turn it into an error
 * result with the raw message, which can hold a connection string, a row value or a library's internals. So
 * registerTenantTool catches it and answers with this instead. Only the error's code or name is logged, never
 * its message, and the reply can't say whether anything was saved, because the failure may have come after a write.
 */
export function unexpectedError(tool: string, error: unknown) {
  safeConsole.error(JSON.stringify({ tool, event: "tool_exception", code: errorCode(error) }));
  const reply = toolError(
    "Something unexpected went wrong, so this may not have finished. Please check whether it went through before you try again, " +
      "and tell Stockroom support if it keeps happening.",
  );
  return tagFailure(reply, "error", "exception");
}

/** Runs a storage call, turning a thrown error into storageError's result. */
export async function withStorage<T>(
  tool: string,
  nextStep: string,
  run: () => Promise<T>,
): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await run();
  } catch (error) {
    return storageError(tool, error, nextStep);
  }
}

/**
 * True when a thrown database error proves the transaction was rolled back, so
 * nothing was saved: Postgres itself answered with a data error (class 22), an
 * integrity error (23), a syntax or access error (42), or a rollback (a
 * serialization failure or deadlock). Anything else, such as a dropped
 * connection or a timeout, is ambiguous: the commit may have happened and only
 * the reply been lost.
 */
export function nothingSaved(error: unknown): boolean {
  return /^(22|23|42)[0-9A-Z]{3}$|^(40001|40P01)$/.test(errorCode(error));
}
