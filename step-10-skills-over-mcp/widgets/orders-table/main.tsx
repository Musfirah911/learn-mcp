import type { App } from "@modelcontextprotocol/ext-apps";
import { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import type { OrderPage } from "../shared/types.ts";
import "../shared/theme.css";
import "./styles.css";

// Everything below is rendered as React text nodes, never as HTML, so a customer
// name like "<img onerror=...>" shows up as plain text.

type Filters = Record<string, unknown>;

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Reads the typed result, or null when the host only gave us text (or the call failed). */
function readPage(result: { structuredContent?: unknown; isError?: boolean }): OrderPage | null {
  if (result.isError) return null;
  const s = result.structuredContent as Partial<OrderPage> | undefined;
  return s && Array.isArray(s.orders) && s.matching ? (s as OrderPage) : null;
}

function textOf(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n").trim();
}

function OrdersTable() {
  const [page, setPage] = useState<OrderPage | null>(null);
  const [fallback, setFallback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The filters Claude used, and the cursors of the pages already shown (for "Previous").
  const filters = useRef<Filters>({});
  const history = useRef<(string | undefined)[]>([]);
  const current = useRef<string | undefined>(undefined);

  const { app, hostContext, error: connectError } = useStockroomApp((created: App) => {
    created.ontoolinput = ({ arguments: args }) => {
      const { cursor: _cursor, ...rest } = (args ?? {}) as Filters;
      filters.current = rest;
    };
    created.ontoolresult = (result) => {
      const next = readPage(result);
      setError(null);
      history.current = [];
      current.current = undefined;
      setPage(next);
      setFallback(next ? null : textOf(result) || "No orders to show.");
    };
  });

  const go = useCallback(
    async (cursor: string | undefined, direction: "next" | "previous") => {
      if (!app || busy) return;
      setBusy(true);
      setError(null);
      try {
        const result = await app.callServerTool({
          name: "list_orders",
          arguments: { ...filters.current, ...(cursor ? { cursor } : {}) },
        });
        const next = readPage(result);
        if (!next) {
          // Keep the page the user is looking at and show the tool's own message.
          setError(textOf(result) || "Could not load that page.");
          return;
        }
        if (direction === "next") history.current.push(current.current);
        else history.current.pop();
        current.current = cursor;
        setPage(next);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Could not load that page.");
      } finally {
        setBusy(false);
      }
    },
    [app, busy],
  );

  const inset = hostContext?.safeAreaInsets;
  const style = inset
    ? { paddingTop: inset.top + 12, paddingRight: inset.right + 12, paddingBottom: inset.bottom + 12, paddingLeft: inset.left + 12 }
    : undefined;

  if (connectError) return <main className="wrap" style={style}><p role="alert">Could not connect: {connectError.message}</p></main>;
  if (!page) return <main className="wrap" style={style}><p className="muted">{fallback ?? "Loading orders…"}</p></main>;

  const canGoBack = history.current.length > 0;
  return (
    <main className="wrap" style={style}>
      <p className="summary">
        {page.matching.orders} {page.matching.orders === 1 ? "order" : "orders"} match, worth {money.format(page.matching.revenue)}
      </p>
      {page.orders.length === 0 ? (
        <p className="muted">No orders on this page.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Date</th>
                <th>Customer</th>
                <th className="num">Lines</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {page.orders.map((o) => (
                <tr key={o.order_no}>
                  <td>{o.order_no}</td>
                  <td>{o.order_date}</td>
                  <td>{o.customer}</td>
                  <td className="num">{o.lines}</td>
                  <td className="num">{money.format(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="pager">
        <button type="button" disabled={busy || !canGoBack} onClick={() => go(history.current[history.current.length - 1], "previous")}>
          Previous
        </button>
        <button type="button" disabled={busy || !page.nextCursor} onClick={() => go(page.nextCursor ?? undefined, "next")}>
          {busy ? "Loading…" : "Next"}
        </button>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
