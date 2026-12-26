import { tracing } from "cloudflare:workers";
import type { TraceContext } from "./trace-context";

/**
 * Logging and tracing helpers. One rule for all of them: they never break the work they describe.
 *
 * Span names and attributes are fixed words and IDs only. Never a name, an email, an argument, SQL,
 * a result or an error's message.
 */

/** console.log and console.error that swallow their own failure. */
export const safeConsole = {
  log(line: string): void {
    try {
      console.log(line);
    } catch {}
  },
  error(line: string): void {
    try {
      console.error(line);
    } catch {}
  },
};

type Attributes = Record<string, string | number | undefined>;

/**
 * Runs `run` inside a custom span. `run` runs exactly once whether or not tracing works, and its result or
 * error is passed on unchanged. The error is not recorded on the span, because its message can quote rows.
 */
export function withSpan<T>(name: string, attributes: Attributes, run: () => Promise<T>): Promise<T> {
  let running: Promise<T> | undefined;
  const once = (): Promise<T> => (running ??= run());
  try {
    return tracing.enterSpan(name, (span) => {
      try {
        span.setAttributes(attributes);
      } catch {}
      return once();
    });
  } catch {
    return once();
  }
}

/** The current trace, to send with a queue message or Workflow input: `{ trace }`, or nothing when not traced. */
export function currentTrace(): { trace?: NonNullable<TraceContext> } {
  try {
    const span = tracing.getActiveSpan();
    if (!span?.isTraced) return {};
    const { traceId, spanId } = span.spanContext();
    return /^0+$/.test(traceId) ? {} : { trace: { traceId, spanId } };
  } catch {
    return {};
  }
}

/** The attributes that tie a consumer's span to the tool call that started the work. */
export const originAttributes = (requestId: string, trace: TraceContext): Attributes => ({
  "request.id": requestId,
  "origin.trace_id": trace?.traceId,
  "origin.span_id": trace?.spanId,
});

/**
 * Why a tool's error result happened, for the tool_call line. "refused": we said no, on purpose.
 * "error": something broke. The tag lives beside the result object and is never sent to the client.
 */
export type ErrorType =
  | "rejected"
  | "invalid_input"
  | "not_admin"
  | "rate_limit"
  | "confirmation"
  | "protocol"
  | "storage"
  | "queue"
  | "workflow"
  | "ai"
  | "config"
  | "exception";
export type Failure = { result: "refused" | "error"; errorType: ErrorType };

const failures = new WeakMap<object, Failure>();

export function tagFailure<T extends object>(value: T, result: Failure["result"], errorType: ErrorType): T {
  failures.set(value, { result, errorType });
  return value;
}

/** An untagged error result is an ordinary refusal: bad dates, an unknown product, a draft already sent. */
export const failureOf = (value: object): Failure => failures.get(value) ?? { result: "refused", errorType: "rejected" };
