import { useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import { type CreatedOrder, type OrderFormChoices } from "../shared/types.ts";
import { CREATE_UNCONFIRMED, connectFailed, logFailure, shownReason } from "../shared/errors.ts";
import "../shared/theme.css";
import "./styles.css";

// The form only collects a customer and product names with quantities. It never sends
// prices, a company or a user: create_order takes those from the catalog and the token.
// Everything renders as text nodes, never HTML.

const MAX_ITEMS = 20;
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
type Line = { product: string; quantity: string };

function readChoices(result: { structuredContent?: unknown; isError?: boolean }): OrderFormChoices | null {
  if (result.isError) return null;
  const s = result.structuredContent as Partial<OrderFormChoices> | undefined;
  return s && Array.isArray(s.customers) && Array.isArray(s.products) ? (s as OrderFormChoices) : null;
}

function OrderForm() {
  const [choices, setChoices] = useState<OrderFormChoices | null>(null);
  const [fallback, setFallback] = useState<string | null>(null);
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: "1" }]);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);
  const [busy, setBusy] = useState(false);

  const { app, hostContext, error: connectError } = useStockroomApp((a) => {
    a.ontoolresult = (result) => {
      const next = readChoices(result);
      setChoices(next);
      setFallback(next ? null : shownReason("order-form", result, "The form could not be opened."));
    };
  });

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!app || busy) return;
    const items = lines.map((l) => ({ product: l.product, quantity: Number(l.quantity) }));
    if (!customer || items.some((i) => !i.product || !Number.isInteger(i.quantity) || i.quantity < 1)) {
      setError("Pick a customer, and a product with a whole-number quantity of at least 1 on every line.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The widget asks the HOST to call create_order. The host sends it to /mcp with the
      // user's own token, so the server checks the caller's company and role on this call
      // exactly as it does when the model calls the tool.
      const result = await app.callServerTool({ name: "create_order", arguments: { customer, items } });
      if (result.isError) {
        // Keep what the user typed, and show the tool's own message.
        setError(shownReason("order-form", result, CREATE_UNCONFIRMED));
        return;
      }
      const order = result.structuredContent as CreatedOrder | undefined;
      if (!order) return setError(shownReason("order-form", result, CREATE_UNCONFIRMED));
      setCreated(order);
      // Tell the conversation in one line, so the model knows the order exists. This is sent as the USER's own
      // message, so it holds only what the server made (the order number and the total), never the customer's name:
      // a name was typed by someone outside Stockroom, and in a user message it would read as the user's words.
      try {
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text: `I created order ${order.order_no}, total ${order.total.toFixed(2)} USD.` }],
        });
      } catch {
        /* The order is saved either way; the host just didn't take the message. */
      }
    } catch (err) {
      logFailure("order-form", err);
      setError(CREATE_UNCONFIRMED);
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setCreated(null);
    setCustomer("");
    setLines([{ product: "", quantity: "1" }]);
    setError(null);
  }

  const inset = hostContext?.safeAreaInsets;
  const style = inset
    ? { paddingTop: inset.top + 12, paddingRight: inset.right + 12, paddingBottom: inset.bottom + 12, paddingLeft: inset.left + 12 }
    : undefined;

  if (connectError) return <main className="wrap" style={style}><p role="alert">{connectFailed}</p></main>;
  if (!choices) return <main className="wrap" style={style}><p className="muted">{fallback ?? "Opening the form…"}</p></main>;

  if (created) {
    return (
      <main className="wrap" style={style}>
        <p className="done">Created {created.order_no} for {created.customer}, total {money.format(created.total)}.</p>
        <ul>{created.lines.map((l) => <li key={l.product}>{l.product}: {l.quantity} × {money.format(l.unit_price)} = {money.format(l.line_total)}</li>)}</ul>
        <button type="button" onClick={reset}>New order</button>
      </main>
    );
  }

  const chosen = new Set(lines.map((l) => l.product));
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const cut = choices.totals.customers > choices.customers.length || choices.totals.products > choices.products.length;

  return (
    <main className="wrap" style={style}>
      <form onSubmit={submit}>
        <div className="field">
          <label htmlFor="customer">Customer</label>
          <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} disabled={busy}>
            <option value="">Choose a customer…</option>
            {choices.customers.map((c) => <option key={c.email} value={c.email}>{c.name} ({c.email})</option>)}
          </select>
        </div>
        <div className="field">
          <label>Products</label>
          {lines.map((l, i) => (
            <div className="line" key={i}>
              <select aria-label={`Product ${i + 1}`} value={l.product} onChange={(e) => setLine(i, { product: e.target.value })} disabled={busy}>
                <option value="">Choose a product…</option>
                {choices.products.map((p) => (
                  <option key={p.name} value={p.name} disabled={chosen.has(p.name) && l.product !== p.name}>{p.name} ({money.format(p.price)})</option>
                ))}
              </select>
              <input aria-label={`Quantity ${i + 1}`} type="number" min={1} max={10000} step={1} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} disabled={busy} />
              <button type="button" aria-label={`Remove line ${i + 1}`} disabled={busy || lines.length === 1} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Remove</button>
            </div>
          ))}
          <button type="button" disabled={busy || lines.length >= MAX_ITEMS} onClick={() => setLines((ls) => [...ls, { product: "", quantity: "1" }])}>Add a product</button>
        </div>
        {cut && <p className="muted">Showing the first {choices.customers.length} customers and {choices.products.length} products. Ask Claude for anyone not listed.</p>}
        {error && <p role="alert" className="error">{error}</p>}
        <div className="actions">
          <button type="submit" disabled={busy}>{busy ? "Creating…" : "Create order"}</button>
        </div>
      </form>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
