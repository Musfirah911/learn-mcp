// The widgets import result types from src/, and that reaches src/observability.ts. The widgets' typecheck
// has no Workers types, so this declares the little of "cloudflare:workers" that file uses. Never bundled.
declare module "cloudflare:workers" {
  type Span = {
    readonly isTraced: boolean;
    spanContext(): { traceId: string; spanId: string };
    setAttributes(attributes: Record<string, string | number | undefined>): unknown;
  };
  export const tracing: {
    enterSpan<T>(name: string, run: (span: Span) => T): T;
    getActiveSpan(): Span | undefined;
  };
}
