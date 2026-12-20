import {
  type CallToolResult,
  type McpServer,
  type ScopeChallengeHandler,
  type ServerContext,
  type ToolAnnotations,
  type ToolCallback,
  requireScopes,
} from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type * as z from "zod";
import { env } from "cloudflare:workers";
import { ACCESS_SCOPE, type ToolAccess, insufficientScopeMessage } from "../auth/scopes";
import { rateLimitError } from "../tools/rate-limit";
import { type TenantContext, requireTenant } from "./context";

/**
 * A tool's input schema. It must be a strict object (z.strictObject), so an
 * argument the tool doesn't define, such as org_id or userId, is refused
 * instead of silently dropped. Zod's types can't tell a strict object from a
 * plain one, so registerTenantTool checks it when the tool is registered.
 */
type StrictInput = z.ZodObject;

/** True for z.strictObject: unknown keys are matched against `never`. */
function isStrict(schema: z.ZodObject): boolean {
  return schema.def.catchall?._zod.def.type === "never";
}

export type TenantToolConfig<I extends StrictInput, O extends z.ZodObject> = {
  title: string;
  description: string;
  inputSchema: I;
  outputSchema: O;
  annotations: ToolAnnotations;
  /**
   * Which scope a connection needs to call this tool: "read", "write" or
   * "admin" (src/auth/scopes.ts). Required, so a new tool can't skip it.
   * This is the app's permission; an admin tool still checks the user's role.
   */
  access: ToolAccess;
  /** A ui:// widget the host renders with this tool's result (MCP Apps). The text result stays for hosts without it. */
  ui?: { resourceUri: string };
};

export type TenantToolHandler<I extends StrictInput> = (
  args: z.output<I>,
  tenant: TenantContext,
  ctx: ServerContext,
) => Promise<CallToolResult>;

/**
 * The scope check for one access class. The SDK runs it before the tool is
 * called (tools/call only) and answers 403 with a WWW-Authenticate
 * `insufficient_scope` challenge when the token lacks the scope, which is how
 * a client learns it can ask the user for more. requireScopes does the check
 * (every scope it names must be in the token); it can't word the message, so
 * we add the plain-language one from SECURITY.md section 7.
 */
export function scopeGate(access: ToolAccess): ScopeChallengeHandler {
  const check = requireScopes(ACCESS_SCOPE[access]);
  return async (context) => {
    const challenge = await check(context);
    return challenge && { ...challenge, errorDescription: insufficientScopeMessage(access) };
  };
}

/**
 * Registers a tool that runs for the caller's company. Every tool in
 * src/tools/ goes through here, never server.registerTool directly, so every
 * tool:
 *   - needs the scope its `access` names (a 403 before the handler runs),
 *   - gets the tenant context the guard resolved for this request (and fails
 *     closed if there is none),
 *   - writes exactly one log line per call: company, user, request, tool,
 *     outcome and duration. Never the arguments, the result, the token or
 *     SQL: those can hold a company's data, and logs are shared by every
 *     company (book lessons 18.12 and 19.10).
 */
export function registerTenantTool<I extends StrictInput, O extends z.ZodObject>(
  server: McpServer,
  name: string,
  config: TenantToolConfig<I, O>,
  handler: TenantToolHandler<I>,
): void {
  // The server is built for every request, so a loose schema fails every call
  // at once, and in the tests, rather than quietly accepting an org_id.
  if (!isStrict(config.inputSchema)) {
    throw new Error(`${name}: the input schema must be z.strictObject, so unknown arguments are refused.`);
  }
  const callback = async (args: z.output<I>, ctx: ServerContext): Promise<CallToolResult> => {
    const tenant = requireTenant(ctx);
    const started = Date.now();
    let outcome: "ok" | "error" | "exception" = "exception";
    try {
      // Every tool that isn't read-only is a write tool, and writes are counted
      // per user. Doing it here means a new write tool can't forget it.
      if (config.annotations.readOnlyHint === false) {
        const limited = await rateLimitError(env, tenant);
        if (limited) {
          outcome = "error";
          return limited;
        }
      }
      const result = await handler(args, tenant, ctx);
      outcome = result.isError ? "error" : "ok";
      return result;
    } finally {
      // Workers' clock only moves on I/O, so this measures the time spent
      // waiting on the database and D1, which is what makes a call slow.
      console.log(
        JSON.stringify({
          event: "tool_call",
          tool: name,
          orgId: tenant.orgId,
          userId: tenant.userId,
          requestId: tenant.requestId,
          outcome,
          durationMs: Date.now() - started,
        }),
      );
    }
  };
  // ToolCallback<I> is a conditional type, and TypeScript can't work it out
  // for a generic I, so this one cast says what is true: the SDK validates the
  // arguments against config.inputSchema (this same I) before calling back.
  const { ui, access, ...rest } = config;
  const base = { ...rest, scopeChallenge: scopeGate(access) };
  if (ui) {
    // registerAppTool sets _meta.ui.resourceUri and the older "ui/resourceUri" key some hosts still read.
    registerAppTool(server, name, { ...base, _meta: { ui: { resourceUri: ui.resourceUri } } }, callback as ToolCallback<I>);
    return;
  }
  server.registerTool<O, I>(name, base, callback as ToolCallback<I>);
}
