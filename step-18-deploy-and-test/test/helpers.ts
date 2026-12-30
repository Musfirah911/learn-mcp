import { env, exports } from "cloudflare:workers";
import { approvalLink, press } from "./approvals";
import { type SignedInUser, cookieOf, signInWithOAuth } from "./oauth";

// Every 2026-07-28 request describes itself: no initialize, no session.
export const PROTOCOL_VERSION = "2026-07-28";

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

export type RpcError = { code: number; message: string; data?: unknown };

/** What a member is told by every tool only an admin may use (SECURITY.md section 7, "403: admins only"). */
export const ADMIN_ONLY_TEXT = "Only a company admin can do this, and you are a member. Nothing was changed. Ask an admin in your company.";

let nextId = 1;

// /mcp needs a token now. Each test file has its own database, so each file
// signs its default user in once, through the real OAuth flow, and reuses it.
let defaultUser: Promise<SignedInUser> | undefined;
const getDefaultUser = () => (defaultUser ??= signInWithOAuth("tester@example.com"));

export async function defaultAccessToken(): Promise<string> {
  return (await getDefaultUser()).accessToken;
}

/** The company a user is in (each test user has only their personal one). */
export async function orgIdOf(userId: string): Promise<string> {
  const row = await (env as unknown as Env).AUTH_DB
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .first<{ organizationId: string }>();
  if (!row) throw new Error(`user ${userId} has no company`);
  return row.organizationId;
}

/** What a client that can show forms declares, so a destructive tool asks with a form (src/confirm/gate.ts). */
export const CAN_SHOW_FORMS = { elicitation: { form: {} } };

/**
 * If a tools/call result is the server asking the user to confirm, says yes the way a person would and returns
 * the parameters for the retry: the word typed in the form, or Approve pressed on the approval page in the
 * person's own browser session (then the same call again, with nothing added). Otherwise null. postRpc uses this
 * so that tests of what a tool DOES don't each have to walk through the question; test/confirm.test.ts and
 * test/approval.test.ts test the question.
 */
export async function answerYes(method: string, params: Record<string, unknown>, result: unknown, accessToken: string): Promise<Record<string, unknown> | null> {
  if (method !== "tools/call" || typeof result !== "object" || result === null) return null;
  const r = result as {
    resultType?: string;
    requestState?: string;
    inputRequests?: { confirm?: { params?: { message?: string } } };
    content?: { text?: string }[];
  };
  if (r.resultType === "input_required" && r.requestState && r.inputRequests?.confirm) {
    const word = /To go ahead, type ([A-Z]+)\./.exec(r.inputRequests.confirm.params?.message ?? "")?.[1];
    return { ...params, requestState: r.requestState, inputResponses: { confirm: { action: "accept", content: { confirm_word: word } } } };
  }
  const link = approvalLink(r.content?.[0]?.text ?? "");
  if (!link) return null;
  const page = await press(link, "approve", cookieOf(accessToken));
  if (page.status !== 200) throw new Error(`Approving failed with ${page.status}: ${await page.text()}`);
  return params;
}

/**
 * Sends one JSON-RPC request to the Worker's own fetch handler and returns the
 * HTTP status and the parsed reply, whatever the status. Use it when a test
 * expects an error the server answers with a non-200 status.
 *
 * A destructive tool answers its first call with a question (src/confirm/gate.ts).
 * This says yes to it and returns the answer to the retry, so a test of the
 * tool itself reads as one call. To see the question, use postRpcRaw.
 */
export async function postRpc<T>(
  method: string,
  params: Record<string, unknown>,
  name?: string,
  accessToken?: string,
  // What this request says the client can do, such as { extensions: { "io.modelcontextprotocol/tasks": {} } }.
  clientCapabilities: Record<string, unknown> = {},
): Promise<{ status: number; body: { result?: T; error?: RpcError } }> {
  const token = accessToken ?? (await defaultAccessToken());
  const first = await postRpcRaw<T>(method, params, name, token, clientCapabilities);
  const retry = await answerYes(method, params, first.body.result, token);
  return retry ? postRpcRaw<T>(method, retry, name, token, clientCapabilities) : first;
}

/** One request, one reply: no confirmation is answered. */
export async function postRpcRaw<T>(
  method: string,
  params: Record<string, unknown>,
  name?: string,
  accessToken?: string,
  // What this request says the client can do, such as { extensions: { "io.modelcontextprotocol/tasks": {} } }.
  clientCapabilities: Record<string, unknown> = {},
): Promise<{ status: number; body: { result?: T; error?: RpcError } }> {
  const token = accessToken ?? (await defaultAccessToken());
  const response = await exports.default!.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      // Calling the Worker directly skips the network, so nothing adds a Host
      // header. The handler requires one (it blocks DNS-rebinding attacks), so
      // send it the way a real client on localhost would.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      // The transport checks these headers against the body.
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0" },
        },
      },
    }),
  });

  const text = await response.text();
  let body: { result?: T; error?: RpcError };
  try {
    body = JSON.parse(text) as { result?: T; error?: RpcError };
  } catch {
    throw new Error(`Expected a JSON-RPC reply, got ${response.status}: ${text}`);
  }
  return { status: response.status, body };
}

/**
 * Like postRpc, but requires a 200 and returns the whole reply, result or
 * error. `name` goes in the Mcp-Name header: the tool name for tools/call, the
 * URI for resources/read, the prompt for prompts/get.
 */
export async function rpcReply<T>(
  method: string,
  params: Record<string, unknown>,
  name?: string,
  accessToken?: string,
): Promise<{ result?: T; error?: RpcError }> {
  const { status, body } = await postRpc<T>(method, params, name, accessToken);
  // On failure, show the body: it says why the server refused the request.
  if (status !== 200) {
    throw new Error(`Expected 200, got ${status}: ${JSON.stringify(body)}`);
  }
  return body;
}

/** Like rpcReply, but returns only the result and fails the test on an error. */
export async function rpc<T>(method: string, params: Record<string, unknown>, name?: string): Promise<T> {
  const body = await rpcReply<T>(method, params, name);
  if (!body.result) throw new Error(`Expected a result, got ${JSON.stringify(body)}`);
  return body.result;
}

export const callTool = (name: string, args: Record<string, unknown>) =>
  rpc<ToolResult>("tools/call", { name, arguments: args }, name);

/** Calls a tool with a given access token, and fails the test on a JSON-RPC error. */
export async function callToolAs(
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const { result, error } = await rpcReply<ToolResult>("tools/call", { name, arguments: args }, name, accessToken);
  if (!result) throw new Error(`Expected a tool result, got ${JSON.stringify(error)}`);
  return result;
}
