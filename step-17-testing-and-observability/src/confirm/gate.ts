import {
  CLIENT_CAPABILITIES_META_KEY,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import type { ToolAccess } from "../auth/scopes";
import { userState } from "../state/stub";
import { type TenantContext, requireTenant } from "../tenant/context";
import { adminOnlyError, toolError } from "../tools/errors";
import { DECLINED, DETAILS_CHANGED, EXPIRED, MISSING, SOMEONE_ELSE, UNAVAILABLE, wordMismatch } from "./messages";
import { tagFailure, safeConsole } from "../observability";

/**
 * Server-side confirmation for destructive and irreversible tools (SECURITY.md R1).
 *
 * A tool's description saying "confirm with the user first" is only a request
 * to the model. This gate makes the server check it: before the tool runs, the
 * user must answer a form (or, for a client that can't show one, the caller
 * must send back a sealed token from a first call).
 *
 * How a confirmation travels, and why it is safe to let the client hold it:
 *
 *   1. The first call is answered with `input_required`: a form that says
 *      exactly what will happen and asks the person to type a word, plus a
 *      `requestState`. The client sends the state back on its retry, so it is
 *      attacker-controlled input (MCP multi round-trip requests, server
 *      requirements 4 and 5). We seal it with the SDK's HMAC codec, so it
 *      can't be made up or altered.
 *   2. What the seal covers is only what we give it. The codec's `bind` gets
 *      the request context, so it binds the company, the user and the method.
 *      The tool and its arguments are not in the context, so they go in the
 *      sealed payload (a digest of the arguments), and this file compares them
 *      with the retried call.
 *   3. The codec adds the expiry, and checks the MAC in constant time.
 *   4. Each confirmation can be used once: its nonce is recorded in the
 *      caller's UserState object (the codec bounds replay, but "at most once"
 *      is the server's job, per the same spec section).
 *
 * The form asks for one word and nothing else. It never asks for a password,
 * a token or payment details: a form's answers pass through the AI app.
 */

/** The argument a client without forms sends back on its second call. Tools add this to their input schema. */
export const CONFIRMATION_TOKEN = "confirmation_token";

/** Declared before confirmationTokenField, which uses it when this module loads. */
const OVERSIZED = "That reply was far larger than a real confirmation, so it was refused. Nothing was changed. Please ask again.";

export const confirmationTokenField = z
  .string()
  .max(2000, { error: OVERSIZED })
  .optional()
  .describe(
    "Leave this out the first time. If a result asks for the user's confirmation and gives a confirmation_token, show the user what it says, and only if they agree call the tool again with exactly the same arguments and this token. It works once, for this user, and expires in a few minutes.",
  );

/** How long a confirmation stays valid: "a few minutes", as the expired message says. */
export const CONFIRM_TTL_SECONDS = 300;

/** The one field of the form, and the key the answer comes back under. */
const FORM_KEY = "confirm";
const WORD_FIELD = "confirm_word";
/** The form offers at most this many characters (maxLength in the form), so a longer answer wasn't typed in it. */
const WORD_MAX = 40;
/** A sealed state or token is a few hundred characters; anything past this isn't one we made. */
const SEALED_MAX = 4000;
/** The form has one question. A reply with many answers isn't a reply to it. */
const ANSWERS_MAX = 10;

export type ConfirmConfig<A> = {
  /** The word the person types, in capitals, such as "REMOVE". Named in the form, so it is read, not guessed. */
  word: string;
  /**
   * Says exactly what will happen, in plain words, from the arguments. Return a
   * result instead to refuse (or finish) without asking: an admin-only tool for
   * a member, a draft that isn't there, a file the tool would reject anyway.
   * It must change nothing.
   */
  describe: (args: A, tenant: TenantContext, ctx: ServerContext) => string | CallToolResult | Promise<string | CallToolResult>;
  /** Only ask when this is true (default: always). generate_sales_report asks only for a report over several years. */
  when?: (args: A, ctx: ServerContext) => boolean;
};

/** What is sealed into requestState. `kind` keeps a form's state from being used as a token and the reverse. */
type ConfirmState = {
  kind: "form" | "token";
  tool: string;
  /** SHA-256 of the tool name and its arguments (without the token), see argsDigest. */
  args: string;
  /** Spent once, in UserState, so the same confirmation can't be used twice. */
  nonce: string;
};

/**
 * The binding: what the codec turns into its HMAC bind tag.
 *
 *   - a fixed label, so this seal can't be mistaken for another use of the key;
 *   - the JSON-RPC method;
 *   - the company and the user, from the verified token (requireTenant).
 *
 * It does NOT hold the tool name, the arguments or the expiry. The codec calls
 * this with the request context only, so anything about the tool call has to
 * go in the payload (ConfirmState) and be compared by confirmGate. The expiry
 * is the codec's own `exp`.
 *
 * JSON, not a joined string, so no value can run into the next one.
 */
export function bindConfirmation(ctx: ServerContext): string {
  const { orgId, userId } = requireTenant(ctx);
  return JSON.stringify(["stockroom-confirm-v1", ctx.mcpReq.method, orgId, userId]);
}

/** A codec for this request, or null when the secret is missing or too short (the codec needs 32 bytes). */
function makeCodec(secret: string | undefined) {
  try {
    return createRequestStateCodec<ConfirmState>({ key: secret ?? "", ttlSeconds: CONFIRM_TTL_SECONDS, bind: bindConfirmation });
  } catch {
    // Log that it is misconfigured, never the value or its length.
    safeConsole.error(JSON.stringify({ event: "confirm_unavailable", reason: "REQUEST_STATE_SECRET is missing or shorter than 32 bytes" }));
    return null;
  }
}

/** The tool call's identity: the same arguments always give the same text, whatever order their keys came in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A digest of the tool and its parsed arguments, so a changed argument is a different confirmation. */
async function argsDigest(tool: string, args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonical({ tool, args }));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const DeclaredCapabilities = z.looseObject({
  [CLIENT_CAPABILITIES_META_KEY]: z
    .looseObject({ elicitation: z.looseObject({ form: z.unknown().optional() }).optional() })
    .optional(),
});

/**
 * True when this request's client declared it can show a form. The spec forbids
 * sending an elicitation to a client that didn't say so, so a client that
 * says nothing gets the two-call fallback. `elicitation: {}` means forms
 * (the rule before modes existed); `{ url: {} }` alone does not.
 */
export function clientCanShowForms(ctx: { mcpReq?: { envelope?: unknown } }): boolean {
  const parsed = DeclaredCapabilities.safeParse(ctx.mcpReq?.envelope ?? {});
  const elicitation = parsed.success ? parsed.data[CLIENT_CAPABILITIES_META_KEY]?.elicitation : undefined;
  return elicitation !== undefined && (elicitation.form !== undefined || Object.keys(elicitation).length === 0);
}

export type GateResult =
  /** confirmed: the call carried a valid confirmation. false: the tool needed none for these arguments. */
  | { proceed: true; confirmed: boolean }
  | { proceed: false; result: CallToolResult | InputRequiredResult; outcome: "asked" | "error" };

const refuse = (text: string): GateResult => ({
  proceed: false,
  result: tagFailure(toolError(text), text === UNAVAILABLE ? "error" : "refused", text === UNAVAILABLE ? "config" : "confirmation"),
  outcome: "error",
});

/** The wire reasons the codec's verify throws, mapped to what the person is told. */
function whyRefused(error: unknown): string {
  return error instanceof Error && error.message === "expired" ? EXPIRED : SOMEONE_ELSE;
}

/** What the form's answer must look like. The content comes from the client, so it is validated, never trusted. */
const FormAnswer = z.object({ [WORD_FIELD]: z.string().max(WORD_MAX) });

/**
 * Decides whether a destructive call may run now. Returns `proceed: true`
 * only for a call that carries a valid confirmation from this user, for this
 * tool and these arguments, that hasn't been used. Anything else returns the
 * result to send back instead: the question, or a plain refusal.
 */
export async function confirmGate<A extends Record<string, unknown>>(input: {
  secret: string | undefined;
  tool: string;
  access: ToolAccess;
  confirm: ConfirmConfig<A>;
  /** The parsed arguments, without the confirmation token. */
  args: A;
  token: string | undefined;
  tenant: TenantContext;
  ctx: ServerContext;
  /**
   * Runs before a question is worked out, so asking counts against the caller's write budget:
   * working out the question can read the database, and a flood of questions must hit the limit too.
   * A refusal it returns is sent back. A confirmed call isn't counted again: its question already was.
   */
  beforeAsk?: () => Promise<CallToolResult | undefined>;
}): Promise<GateResult> {
  const { tool, confirm, args, token, tenant, ctx } = input;
  if (confirm.when && !confirm.when(args, ctx)) return { proceed: true, confirmed: false };

  // An admin tool is not offered to a member: they would type a word and then be refused.
  // The tool's own handler checks the role again.
  if (input.access === "admin" && tenant.role !== "admin") {
    return { proceed: false, result: adminOnlyError(), outcome: "error" };
  }

  const codec = makeCodec(input.secret);
  if (!codec) return refuse(UNAVAILABLE);
  const digest = await argsDigest(tool, args);

  const ask = async (): Promise<GateResult> => {
    const limited = await input.beforeAsk?.();
    if (limited) return { proceed: false, result: limited, outcome: "error" };
    const summary = await confirm.describe(args, tenant, ctx);
    if (typeof summary !== "string") {
      return { proceed: false, result: summary, outcome: summary.isError ? "error" : "asked" };
    }
    const nonce = crypto.randomUUID();
    const base = { tool, args: digest, nonce };

    if (clientCanShowForms(ctx)) {
      const requestState = await codec.mint({ kind: "form", ...base }, ctx);
      return {
        proceed: false,
        outcome: "asked",
        result: inputRequired({
          inputRequests: {
            [FORM_KEY]: inputRequired.elicit({
              message: `${summary}\n\nTo go ahead, type ${confirm.word}. If you don't want this, decline and nothing will be changed.`,
              requestedSchema: {
                type: "object",
                properties: {
                  [WORD_FIELD]: {
                    type: "string",
                    title: `Type ${confirm.word} to confirm`,
                    description: "Only the word. Never type a password, a token or payment details here.",
                    maxLength: WORD_MAX,
                  },
                },
                required: [WORD_FIELD],
              },
            }),
          },
          requestState,
        }),
      };
    }

    // No forms: the model gets the summary and a sealed token, and must send the token back.
    // It is an error result because nothing has been done, and because the tools' output
    // schemas have no place for it (the SDK doesn't check an error result against them).
    const sealed = await codec.mint({ kind: "token", ...base }, ctx);
    return {
      proceed: false,
      outcome: "asked",
      result: {
        ...toolError(
          `${MISSING}\n\n${summary}\n\n` +
            `Show the user exactly this and ask whether to go ahead. Only if they say yes, call ${tool} again with exactly the same arguments and ${CONFIRMATION_TOKEN} set to:\n${sealed}\n` +
            "The token works once, for this user and these arguments, and expires in a few minutes.",
        ),
        _meta: { "stockroom/confirmation": { tool, token: sealed, expiresInSeconds: CONFIRM_TTL_SECONDS } },
      },
    };
  };

  /** Checks a sealed value: made for this user and company, not expired, and for this tool and these arguments. */
  const open = async (sealed: string, kind: ConfirmState["kind"]): Promise<ConfirmState | GateResult> => {
    let state: ConfirmState;
    try {
      state = await codec.verify(sealed, ctx);
    } catch (error) {
      return refuse(whyRefused(error));
    }
    if (state.kind !== kind) return refuse(SOMEONE_ELSE);
    if (state.tool !== tool || state.args !== digest) return refuse(DETAILS_CHANGED);
    return state;
  };

  /** Spends the confirmation. A second use finds the nonce taken. */
  const spend = async (state: ConfirmState): Promise<GateResult> => {
    const expiresAt = Date.now() + (CONFIRM_TTL_SECONDS + 60) * 1000;
    const first = await userState(tenant).consumeConfirmation(state.nonce, expiresAt);
    return first ? { proceed: true, confirmed: true } : refuse(SOMEONE_ELSE);
  };

  const echoed = ctx.mcpReq.requestState<unknown>();
  const answers = ctx.mcpReq.inputResponses;

  // Bounds first, before anything is verified or parsed: these come from the client.
  if ((typeof echoed === "string" && echoed.length > SEALED_MAX) || (answers && Object.keys(answers).length > ANSWERS_MAX)) {
    return refuse(OVERSIZED);
  }

  // The form path: a retry that carries the state we sealed.
  if (typeof echoed === "string") {
    const opened = await open(echoed, "form");
    if ("proceed" in opened) return opened;

    const answer = inputResponse(answers, FORM_KEY);
    // A valid state but no answer: the client retried without asking. Ask again, with a fresh state.
    if (answer.kind !== "elicit") return ask();
    if (answer.action !== "accept") return refuse(DECLINED);

    const typed = FormAnswer.safeParse(answer.content);
    if (!typed.success || typed.data[WORD_FIELD].trim().toUpperCase() !== confirm.word) return refuse(wordMismatch(confirm.word));
    return spend(opened);
  }

  // An answer with no state to prove it was asked for: refused, never trusted.
  if (answers?.[FORM_KEY] !== undefined) return refuse(MISSING);

  // The fallback path: the second call, with the token from the first.
  if (token !== undefined && token !== "") {
    if (token.length > SEALED_MAX) return refuse(OVERSIZED);
    const opened = await open(token, "token");
    if ("proceed" in opened) return opened;
    return spend(opened);
  }

  return ask();
}
