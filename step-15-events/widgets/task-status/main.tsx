import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";
import { type ReportStarted, type ReportStatusResult, type ReportSummary, textOf } from "../shared/types.ts";
import "../shared/theme.css";
import "./styles.css";

// One card for a sales report, from "started" to "finished". It shows what the report is doing in plain
// words, and refreshes itself until it ends, then shows the figures. Every sentence about progress or
// a stop comes from the server (the same one a task shows), so a person reads the same reason here,
// in the chat and in any app that follows tasks. All text renders as text nodes, never HTML.

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const whole = new Intl.NumberFormat("en-US");

// How soon to look after the report starts, and how long to wait after a failed look. Later looks
// follow the pace the server asks for (poll_interval_ms).
const FIRST_CHECK_MS = 1_500;
const RETRY_MS = 15_000;

const yearsLabel = (year: number, end: number | null) => (end ? `${year} to ${end}` : `${year}`);

const monthName = (ym: string) => {
  const d = new Date(`${ym}-01T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? ym : new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(d);
};

function readStatus(result: { structuredContent?: unknown; isError?: boolean }): ReportStatusResult | null {
  if (result.isError) return null;
  const s = result.structuredContent as Partial<ReportStatusResult> | undefined;
  return s && typeof s.report_id === "string" && typeof s.state === "string" && typeof s.task_status === "string" ? (s as ReportStatusResult) : null;
}

function readStarted(result: { structuredContent?: unknown; isError?: boolean }): ReportStarted | null {
  if (result.isError) return null;
  const s = result.structuredContent as Partial<ReportStarted> | undefined;
  return s && typeof s.year === "number" && (s.status === "running" || s.status === "needs_confirmation") ? (s as ReportStarted) : null;
}

/** The card's heading, in words a person would say. */
function headline(r: ReportStatusResult): string {
  switch (r.task_status) {
    case "input_required":
      return "Waiting for your confirmation";
    case "completed":
      return "Report published";
    case "cancelled":
      return "Report cancelled";
    case "failed":
      return "Report stopped";
    default:
      return r.state === "awaiting_approval" ? "Built, waiting for approval" : "Building the report";
  }
}

/** "Month 3 of 12", while the report is gathering its months. Other steps have no count to show. */
function monthProgress(r: ReportStatusResult): { done: number; total: number } | null {
  const m = /^load-(\d{4})-(\d{2})$/.exec(r.step);
  if (!m || r.task_status !== "working") return null;
  const total = ((r.end_year ?? r.year) - r.year + 1) * 12;
  const done = (Number(m[1]) - r.year) * 12 + Number(m[2]) - 1;
  return done >= 0 && done < total ? { done, total } : null;
}

type Row = { name: string; orders: number; units: number; revenue: number };

function Figures({ rows, label, first }: { rows: Row[]; label: string; first: string }) {
  return (
    <>
      <p className="summary">{label}</p>
      <div className="scroll">
        <table aria-label={label}>
          <thead>
            <tr>
              <th>{first}</th>
              <th className="num">Orders</th>
              <th className="num">Units</th>
              <th className="num">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.name}-${i}`}>
                <td>{r.name}</td>
                <td className="num">{whole.format(r.orders)}</td>
                <td className="num">{whole.format(r.units)}</td>
                <td className="num">{money.format(r.revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Report({ s, preview }: { s: ReportSummary; preview: boolean }) {
  return (
    <>
      <p className="summary">
        {preview ? "Preview, not published yet: " : ""}
        {yearsLabel(s.year, s.end_year ?? null)}: {whole.format(s.totals.orders)} orders, {whole.format(s.totals.units)} units, {money.format(s.totals.revenue)}
      </p>
      <Figures label="Sales by month" first="Month" rows={s.by_month.map((m) => ({ ...m, name: monthName(m.month) }))} />
      {s.top_products.length > 0 && <Figures label="Top products" first="Product" rows={s.top_products} />}
      {s.top_customers.length > 0 && <Figures label="Top customers" first="Customer" rows={s.top_customers} />}
      {s.note && <p className="muted">{s.note}</p>}
    </>
  );
}

function TaskStatus() {
  // The report being followed: its ID, the years it covers (known before the first look), and the latest look.
  const [reportId, setReportId] = useState<string | null>(null);
  const [years, setYears] = useState<{ year: number; end_year: number | null } | null>(null);
  const [report, setReport] = useState<ReportStatusResult | null>(null);
  // A report over several years that a client without tasks must have a yes for before it starts.
  const [asked, setAsked] = useState<ReportStarted | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Counts every look, so the next one is scheduled even when a look fails twice in a row.
  const [looks, setLooks] = useState(0);

  const { app, hostContext, error: connectError } = useStockroomApp((created) => {
    created.ontoolresult = (result) => {
      setError(null);
      setNote(null);
      setAsked(null);
      const status = readStatus(result);
      if (status) {
        setYears({ year: status.year, end_year: status.end_year });
        setReportId(status.report_id);
        return setReport(status);
      }
      const started = readStarted(result);
      if (started?.status === "needs_confirmation") {
        setYears({ year: started.year, end_year: started.end_year });
        setReportId(null);
        setReport(null);
        return setAsked(started);
      }
      if (started?.report_id) {
        setYears({ year: started.year, end_year: started.end_year });
        setReportId(started.report_id);
        return setReport(null);
      }
      // A tool error, or a host that gave only text: show the tool's own plain message.
      setReportId(null);
      setReport(null);
      if (result.isError) setError(textOf(result) || "The report couldn't be shown just now.");
      else setNote(textOf(result) || "No report to show.");
    };
  });

  // The widget asks the HOST to call get_report_status. The call goes through the host to /mcp with the
  // user's own token, so it sees only the user's own company's reports, like any other call.
  const look = useCallback(async () => {
    if (!app || !reportId || busy) return;
    setBusy(true);
    try {
      const result = await app.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } });
      const next = readStatus(result);
      if (next) {
        setError(null);
        setReport(next);
      } else {
        setError(textOf(result) || "We couldn't check the report just now. We'll try again shortly.");
      }
    } catch {
      setError("We couldn't check the report just now. We'll try again shortly.");
    } finally {
      setBusy(false);
      setLooks((n) => n + 1);
    }
  }, [app, reportId, busy]);

  // Look again when the server says to, until the report has ended: then nothing more changes.
  useEffect(() => {
    if (!app || !reportId || report?.finished) return;
    const wait = error ? RETRY_MS : (report?.poll_interval_ms ?? FIRST_CHECK_MS);
    const timer = setTimeout(look, wait);
    return () => clearTimeout(timer);
    // `look` is left out on purpose: it changes whenever `busy` does, which would restart the timer.
  }, [app, reportId, report, error, looks]);

  const inset = hostContext?.safeAreaInsets;
  const style = inset
    ? { paddingTop: inset.top + 12, paddingRight: inset.right + 12, paddingBottom: inset.bottom + 12, paddingLeft: inset.left + 12 }
    : undefined;

  if (connectError) return <main className="wrap" style={style}><p role="alert">Could not connect: {connectError.message}</p></main>;
  if (error && !reportId) return <main className="wrap" style={style}><p role="alert" className="error">{error}</p></main>;
  if (note) return <main className="wrap" style={style}><p className="muted">{note}</p></main>;

  if (asked) {
    return (
      <main className="wrap" style={style}>
        <p className="summary">Sales report for {yearsLabel(asked.year, asked.end_year)}</p>
        <div className="state" role="status">
          <p className="headline">Needs your OK first</p>
          <p>
            This report would cover {asked.orders === undefined ? "a large number of" : `about ${whole.format(asked.orders)}`} orders. Nothing has been started yet.
            Say yes in the chat if you want it built.
          </p>
        </div>
      </main>
    );
  }

  if (!years) return <main className="wrap" style={style}><p className="muted">Loading the report…</p></main>;

  const ended = report?.finished ?? false;
  const bad = report?.task_status === "cancelled" || report?.task_status === "failed";
  const progress = report ? monthProgress(report) : null;
  // A stopped report says why, in the words the server recorded; otherwise the current sentence.
  const words = report ? (bad ? (report.reason ?? report.message) : report.message) : "The report has started. Checking how it is going…";

  return (
    <main className="wrap" style={style}>
      <p className="summary">Sales report for {yearsLabel(years.year, years.end_year)}</p>
      <div className={bad ? "state state-bad" : "state"} role="status">
        <p className="headline">{report ? headline(report) : "Building the report"}</p>
        <p>{words}</p>
        {report?.task_status === "input_required" && (
          <p className="muted">Confirm in the app that started the report. Nothing is built until it is confirmed.</p>
        )}
        {!ended && report?.state !== "awaiting_approval" && report?.task_status !== "input_required" && (
          <>
            <progress
              aria-label="Report progress"
              {...(progress ? { value: progress.done, max: progress.total } : {})}
            />
            {progress && <p className="muted">Month {progress.done + 1} of {progress.total}</p>}
          </>
        )}
      </div>
      {report?.summary && (report.task_status === "completed" || report.state === "awaiting_approval") && (
        <Report s={report.summary} preview={report.task_status !== "completed"} />
      )}
      {!ended && (
        <div className="actions">
          <button type="button" disabled={busy || !reportId} onClick={look}>Check now</button>
          <span className="muted">This card refreshes by itself.</span>
        </div>
      )}
      {error && <p role="alert" className="error">{error}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
