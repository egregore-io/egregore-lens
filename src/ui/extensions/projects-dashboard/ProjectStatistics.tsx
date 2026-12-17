import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { statisticsQuery } from "./projectStatisticsCache";
import { ProjectModelUsage, ProjectWorkUsage, type ProjectStatisticsSnapshot as Snapshot } from "@/ui/extensions/host";
import "./project-statistics.css";

type Ticket = Snapshot["tickets"][number];
type Detail = (title: string, content: ReactNode) => void;
type Props = { owner?: object; revision?: string; projectId: string; name: string; onBack(): void };

export function ProjectStatistics(props: Props) {
  const [days, setDays] = useState<7 | 14>(7);

  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return <StatisticsPeriod {...props} key={JSON.stringify([props.projectId, days, timezone])}
    days={days} select={setDays} timezone={timezone} />;
}

function StatisticsPeriod({ projectId, name, onBack, days, timezone, select, owner, revision = "" }: Props & {
  days: 7 | 14; timezone: string; select(days: 7 | 14): void;
}) {
  const query = useMemo(() => statisticsQuery(owner, projectId, days, timezone), [owner, projectId, days, timezone]);
  const [result, setResult] = useState(() => ({ query, value: query.peek() }));
  const snapshot = result.query === query ? result.value : query.peek();
  const [attempt, setAttempt] = useState(0);
  const [day, setDay] = useState(() => new Date().toDateString());
  const manual = useRef(false);
  const refresh = () => { manual.current = true; setAttempt(n => n + 1); setSheet(undefined); };
  useEffect(() => {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(() => setDay(new Date().toDateString()), midnight.getTime() - Date.now());
    return () => window.clearTimeout(timer);
  }, [day]);
  const [failed, setFailed] = useState(false);
  const [sheet, setSheet] = useState<{ title: string; content: ReactNode }>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let active = true;
    setFailed(false);
    setSheet(undefined);
    const request = query.load(JSON.stringify([revision, day]), manual.current);
    manual.current = false;
    void request.then(value => {
      if (active) setResult({ query, value });
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [query, revision, day, attempt]);
  useEffect(() => {
    if (sheet) dialog.current?.showModal();
  }, [sheet]);
  const show: Detail = (title, content) => setSheet({ title, content });
  const sources = () => show("Data sources", <>
    <p><b>Action Board · {timezone}</b></p>
    <button className="link" onClick={refresh}>Refresh</button>
    <p>Top-level tickets in metric-enabled columns. Ideas, dropped tickets and children are excluded.
      Dates use creation and recorded completion times. Today is partial.</p>
    <p>Cycle time runs from the earliest recorded start or move to In progress until completion.
      Missing dates are excluded. Select a day to inspect its tickets.</p>
    <p>Reviews count explicit Passed and Held updates, including repeat reviews. Assignments reflect the current Board.</p>
    <p>Build dates use the Board link time. Each run counts once, using its latest result linked in this period.
      Only passed and failed runs enter the pass rate.</p>
    <p><b>Nexus Proxy</b></p>
    <p>Model usage counts proxied requests attributed to this project: by PACT episode, then the Board ticket
      the agent was working on, then the agent’s only linked project. Unattributed usage is left out.
      Cost is an estimate from model prices; a model without a price shows —. Account balances and reservations aren’t spend.</p>
    <p>Work splits the same usage by ticket, role, PACT episode or review round. Usage with no ticket at the
      time of the request shows as Unattributed; active time isn’t split for it.</p>
  </>);
  return <div className="project-statistics">
    <main>
      <nav><button className="link" onClick={onBack}><i aria-hidden="true">◈</i>{name}<span>/</span>Control Center</button>
        <button className="info" onClick={sources}>Data sources</button></nav>
      <header>
        <div><h1>Project statistics</h1>
          {snapshot && <p>{shortDate(snapshot.start_ms)} – {new Date(snapshot.end_ms).toLocaleString("en-GB", {
            day: "2-digit", month: "short", year: "numeric",
          })} · {new Date(snapshot.end_ms).toLocaleTimeString("en-GB", {hour: "2-digit", minute: "2-digit"})} · Board snapshot</p>}</div>
        <div className="range">{([7, 14] as const).map(n =>
          <button key={n} aria-pressed={days === n} onClick={() => select(n)}>{n} days</button>)}</div>
      </header>
      {failed && <p role="alert">{snapshot ? "Could not refresh. Showing the previous snapshot." : "Board statistics unavailable."} <button className="link" onClick={refresh}>Retry</button></p>}
      {!snapshot ? failed ? null : <p role="status">Reading Board records…</p> : <>
          {snapshot.partial && <p role="status">Partial snapshot · the Board record limit was reached. Counts and rates cover only the records shown.</p>}
          <StatisticsGrid name={name} snapshot={snapshot} show={show} sources={sources}
            projectId={projectId} period={days} timezone={timezone} />
        </>}
      {/* Work reads Nexus analytics, not the Board snapshot: it stays mounted while the snapshot loads
          or refreshes, so a ticket link's focus is kept (T-1776). */}
      <div className="statistics-grid statistics-work">
        <ProjectWorkUsage projectId={projectId} days={days} timezone={timezone} />
      </div>
      {snapshot && <footer><span>{snapshot.total} eligible {snapshot.total === 1 ? "ticket" : "tickets"} · {snapshot.missing} closed without a date excluded from trends</span>
        <span>{timezone} · Today is partial</span></footer>}
    </main>
    {sheet && <dialog ref={dialog} aria-label={sheet.title} onClose={() => setSheet(undefined)}>
      <div className="row"><h2>{sheet.title}</h2><button className="info" onClick={() => dialog.current?.close()}>Close</button></div>
      <div className="data">{sheet.content}</div>
    </dialog>}
  </div>;
}

const shortDate = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
const duration = (minutes: number) => minutes >= 1440 ? (minutes / 1440).toFixed(1) + "d"
  : minutes < 60 ? Math.round(minutes) + "m" : (minutes / 60).toFixed(1) + "h";
const percent = (part: number, total: number) => total ? Math.round(100 * part / total) + "%" : "—";

function ticketRows(tickets: Ticket[], field: "opened_ms" | "closed_ms" = "closed_ms") {
  return tickets.length ? tickets.map(t => <div className="row" key={t.ref}>
    <b>{t.ref}</b><small>{shortDate(t[field]!)}</small>
    <span>{t.assignee}{field === "closed_ms" && t.cycle_minutes != null && " · " + duration(t.cycle_minutes)}</span>
  </div>) : <p>None recorded.</p>;
}

function StatisticsGrid({ name, snapshot, show, sources, projectId, period, timezone }: {
  name: string; snapshot: Snapshot; show: Detail; sources(): void; projectId: string; period: 7 | 14; timezone: string;
}) {
  const { tickets, days, start_ms, end_ms, builds } = snapshot;
  const closed = tickets.filter(t => t.closed_ms != null);
  const opened = tickets.filter(t => t.opened_ms != null);
  const cycles = closed.flatMap(t => t.cycle_minutes == null ? [] : [t.cycle_minutes]).sort((a, b) => a - b);
  const median = (cycles[Math.floor((cycles.length - 1) / 2)] + cycles[Math.floor(cycles.length / 2)]) / 2;
  const daily = Array.from({ length: days }, (_, i) => {
    const date = new Date(start_ms);
    date.setDate(date.getDate() + i);
    const start = date.getTime();
    const stop = date.setDate(date.getDate() + 1);
    return { start, opened: opened.filter(t => t.opened_ms! >= start && t.opened_ms! < stop),
      closed: closed.filter(t => t.closed_ms! >= start && t.closed_ms! < stop) };
  });
  const peak = Math.max(1, ...daily.flatMap(d => [d.opened.length, d.closed.length]));
  const groups = new Map<string, Ticket[]>();
  for (const ticket of closed) {
    if (!groups.has(ticket.assignee)) groups.set(ticket.assignee, []);
    groups.get(ticket.assignee)!.push(ticket);
  }
  const agents = [...groups].sort((a, b) => b[1].length - a[1].length);
  return <div className="statistics-grid">
    <article className="flow">
      <div className="row"><h2>Ticket flow</h2><small>{shortDate(start_ms)} – {shortDate(end_ms)}</small></div>
      <div className="figures">
        <div><small><i className="dot" />Opened</small><strong>{opened.length}</strong></div>
        <div><small><i className="dot closed" />Closed</small><strong>{closed.length}</strong></div>
        <div><small>Median cycle</small><strong>{cycles.length ? duration(median) : "—"}</strong></div>
      </div>
      <div className="chart">{daily.map(d => {
        const date = shortDate(d.start);
        const label = date + " · " + d.opened.length + " opened · " + d.closed.length + " closed";
        return <button key={d.start} title={label} aria-label={label}
          onClick={() => show(date, <><p>Opened</p>{ticketRows(d.opened, "opened_ms")}<p>Closed</p>{ticketRows(d.closed)}</>)}>
          <span className="pair"><i style={{ height: (100 * d.opened.length / peak) + "%" }} />
            <i style={{ height: (100 * d.closed.length / peak) + "%" }} /></span><small>{date.slice(0, 2)}</small>
        </button>;
      })}</div>
      <div className="series"><span>Cycle measured on {cycles.length} of {closed.length} {closed.length === 1 ? "closure" : "closures"}</span>
        <button className="link" onClick={() => show("Closed tickets", ticketRows(closed))}>View closed <ChevronRight aria-hidden="true" size={15} /></button></div>
    </article>
    <Reviews reviews={snapshot.reviews} show={show} />
    <article className="agents">
      <div className="row"><h2>Closed by assignee</h2><small>{closed.length} {closed.length === 1 ? "ticket" : "tickets"}</small></div>
      <p>Grouped by current assignment.</p>
      {agents.slice(0, 6).map(([agent, items]) => <button className="entry" key={agent} onClick={() => show(agent, ticketRows(items))}>
        <span className="name">{agent}</span><span className="track"><i style={{ width: percent(items.length, agents[0][1].length) }} /></span>
        <b>{items.length}</b></button>)}
      <button className="link" onClick={() => show("All assignments", ticketRows(agents.flatMap(([, rows]) => rows)))}>All assignments <ChevronRight aria-hidden="true" size={15} /></button>
    </article>
    <ProjectModelUsage projectId={projectId} projectName={name} days={period} timezone={timezone} onSources={sources} />
    <Builds builds={builds} show={show} />
  </div>;
}

function Reviews({ reviews, show }: { reviews: Snapshot["reviews"]; show: Detail }) {
  const passed = reviews.filter(r => r.verdict === "passed");
  const held = reviews.filter(r => r.verdict === "held");
  const rate = percent(passed.length, reviews.length);
  return <article className="reviews">
    <div className="row"><h2>Reviews</h2><small>{reviews.length} {reviews.length === 1 ? "verdict" : "verdicts"}</small></div>
    <div className="ring" data-empty={!reviews.length} style={{ "--p": reviews.length ? rate : "0%" } as CSSProperties}>
      <div><strong>{rate}</strong><small>Passed</small></div></div>
    <div className="score">{([["Passed", passed], ["Held", held]] as const).map(([label, rows]) =>
      <button key={label} onClick={() => show(label, rows.length ? rows.map((r, index) =>
        <div className="row" key={index}><b>{r.ref}</b><small>{new Date(r.at_ms).toLocaleString()}</small><span>{r.verdict}</span></div>
      ) : <p>None recorded.</p>)}><i className={label === "Held" ? "dot held" : "dot closed"} />{label} <b>{rows.length}</b></button>)}</div>
    <p>Each recorded verdict counts, including repeat reviews.</p>
  </article>;
}

function Builds({ builds, show }: { builds: Snapshot["builds"]; show: Detail }) {
  const count = (status: string) => builds.filter(b => b.status === status).length;
  const passed = count("passed");
  const completed = passed + count("failed");
  return <aside className="builds">
    <div className="row"><h2>Builds</h2><span className="tag">{builds.length ? "Board links" : "Missing links"}</span></div>
    {!builds.length ? <p>No linked build results on the included tickets. Run count and pass rate are unavailable.</p> : <>
      <p>{builds.length} {builds.length === 1 ? "run" : "runs"} · {percent(passed, completed)} passed ({passed} of {completed} completed)</p>
      <p>{count("failed")} failed · {count("interrupted")} interrupted · {count("unknown")} unknown</p>
      <button className="link" onClick={() => show("Builds by link date", builds.map(b =>
        <div className="row" key={b.run_id}><b>{b.ref}</b><small>{shortDate(b.at_ms)}</small><span>{b.run_id} · {b.status}</span></div>))}>View runs <ChevronRight aria-hidden="true" size={15} /></button>
    </>}
  </aside>;
}
