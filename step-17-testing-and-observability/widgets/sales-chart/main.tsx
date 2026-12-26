import { useCallback, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import { type SalesSummaryResult } from "../shared/types.ts";
import { VIEW_FAILED, connectFailed, logFailure, shownReason } from "../shared/errors.ts";
import "../shared/theme.css";
import "./styles.css";

// The chart shows the aggregated rows get_sales_summary already returns (at most 25),
// never individual orders. Every value is also written as text on the bar and in the
// table below, so nothing depends on colour. All text renders as text nodes, never HTML.

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const GROUPS = ["month", "product", "customer"] as const;

function readSummary(result: { structuredContent?: unknown; isError?: boolean }): SalesSummaryResult | null {
  if (result.isError) return null;
  const s = result.structuredContent as Partial<SalesSummaryResult> | undefined;
  return s && Array.isArray(s.rows) && Array.isArray(s.columns) && s.totals ? (s as SalesSummaryResult) : null;
}

const asText = (v: string | number | null | undefined) => (v === null || v === undefined ? "" : String(v));

function Bars({ data }: { data: SalesSummaryResult }) {
  const labelKey = data.columns[0] ?? "";
  const rows = data.rows.map((r) => ({ label: asText(r[labelKey]), revenue: Number(r.revenue ?? 0) }));
  const max = Math.max(1, ...rows.map((r) => r.revenue));
  const rowH = 28;
  const labelW = 150;
  const barMax = 330;
  const height = rows.length * rowH + 4;
  return (
    <svg viewBox={`0 0 640 ${height}`} role="img" aria-label={`Revenue by ${data.group_by}: ${rows.length} bars. The table below lists the same numbers.`}>
      <line className="axis" x1={labelW} x2={labelW} y1={0} y2={height} />
      {rows.map((r, i) => {
        const w = Math.max(2, (r.revenue / max) * barMax);
        const y = i * rowH + 4;
        return (
          <g key={`${r.label}-${i}`}>
            <text className="label" x={labelW - 8} y={y + 15} textAnchor="end">{r.label.length > 20 ? `${r.label.slice(0, 19)}…` : r.label}</text>
            <rect className="bar" x={labelW} y={y} width={w} height={rowH - 8} rx={3} />
            <text className="value" x={labelW + w + 6} y={y + 15}>{money.format(r.revenue)}</text>
          </g>
        );
      })}
    </svg>
  );
}

function SalesChart() {
  const [data, setData] = useState<SalesSummaryResult | null>(null);
  const [fallback, setFallback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const args = useRef<Record<string, unknown>>({});

  const { app, hostContext, error: connectError } = useStockroomApp((created) => {
    created.ontoolinput = ({ arguments: a }) => {
      args.current = { ...(a ?? {}) };
    };
    created.ontoolresult = (result) => {
      const next = readSummary(result);
      setError(null);
      setData(next);
      setFallback(next ? null : shownReason("sales-chart", result, "No sales to show."));
    };
  });

  // Regroup: the widget asks the HOST to call get_sales_summary again. The call goes
  // through the host to /mcp with the user's own token, so the same tenant checks run.
  const regroup = useCallback(
    async (group_by: string) => {
      if (!app || busy) return;
      setBusy(true);
      setError(null);
      try {
        const next_args = { ...args.current, group_by };
        const result = await app.callServerTool({ name: "get_sales_summary", arguments: next_args });
        const next = readSummary(result);
        if (!next) return setError(shownReason("sales-chart", result, VIEW_FAILED));
        args.current = next_args;
        setData(next);
      } catch (e) {
        logFailure("sales-chart", e);
        setError(VIEW_FAILED);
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

  if (connectError) return <main className="wrap" style={style}><p role="alert">{connectFailed}</p></main>;
  if (!data) return <main className="wrap" style={style}><p className="muted">{fallback ?? "Loading sales…"}</p></main>;

  return (
    <main className="wrap" style={style}>
      <p className="summary">
        Sales by {data.group_by}: {data.totals.orders} orders, {data.totals.units} units, {money.format(data.totals.revenue)}
      </p>
      <div className="controls">
        <label htmlFor="group">Group by</label>
        <select id="group" value={data.group_by} disabled={busy} onChange={(e) => regroup(e.target.value)}>
          {GROUPS.map((g) => <option key={g} value={g}>{g}</option>)}
        </select>
      </div>
      {data.rows.length === 0 ? (
        <p className="muted">No sales in this period.</p>
      ) : (
        <>
          <Bars data={data} />
          <div className="scroll">
            <table>
              <caption>{data.truncated ? `Showing ${data.rows.length} of ${data.groups}.` : "All rows shown."}</caption>
              <thead>
                <tr>{data.columns.map((c) => <th key={c} className={c === "revenue" || c === "orders" || c === "units" ? "num" : undefined}>{c}</th>)}</tr>
              </thead>
              <tbody>
                {data.rows.map((r, i) => (
                  <tr key={i}>
                    {data.columns.map((c) => (
                      <td key={c} className={c === "revenue" || c === "orders" || c === "units" ? "num" : undefined}>
                        {c === "revenue" ? money.format(Number(r[c] ?? 0)) : asText(r[c])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {error && <p role="alert" className="error">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
