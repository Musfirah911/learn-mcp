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
 * For a storage failure (the database unreachable, a timeout, a failed query):
 * logs the real error for us (Workers observability keeps it) and gives the
 * model a short, safe message with what to do, instead of the internal error
 * text, which could reveal table names or SQL.
 */
export function storageError(tool: string, error: unknown, nextStep: string) {
  console.error(JSON.stringify({ tool, event: "storage_error", message: String(error) }));
  return toolError(`The database couldn't be reached, so ${tool} didn't finish. ${nextStep}`);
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
