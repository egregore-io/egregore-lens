import { useState } from "react";
import {
  Ban, Check, ChevronDown, ChevronUp, Circle, Clock3, Eye, List, MessageSquare,
  PackageCheck, Pause, ShieldCheck, TriangleAlert, type LucideIcon,
} from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { useOpenTaskTabOptional, type ProjectActivityEntry } from "@/ui/extensions/host";
import { formatExactActivityTime } from "./ProjectActivityPanel";
import { useProjectActivity, type ProjectActivityFetcher, type UseProjectActivityResult } from "./useProjectActivity";
import "./OverviewActivity.css";

type Mode = "key" | "everything";
type Props = {
  projectId: string;
  onOpenDecision?(ref: string): void;
  onOpenThread?(threadId: string): void;
  onOpenTask?(ref: string): void;
  fetcher?: ProjectActivityFetcher;
};
type OpenEntry = (entry: ProjectActivityEntry) => void;
const MARKS: Record<string, [string, LucideIcon]> = {
  column_review: ["Moved to a column currently used for review", Eye],
  column_done: ["Moved to a column currently used for completed tickets", Check],
  column_waiting: ["Moved to a column currently used for waiting tickets", Ban],
  review: ["Moved to review", Eye], done: ["Done", Check], blocked: ["Blocked", Ban],
  verdict: ["Passed review", ShieldCheck], held: ["Review held", Pause], ready: ["Build ready", PackageCheck],
  your_comment: ["Your comment", MessageSquare], your_decision: ["Your decision", MessageSquare],
  urgent: ["Created ticket currently marked urgent", TriangleAlert], bulk: ["Several changes", List], minor: ["Change", Circle],
};

function Pager({ feed }: { feed: UseProjectActivityResult }) {
  if (!feed.hasMore) return null;
  return <>
    {feed.olderError && <p role="status">{feed.olderError}</p>}
    <button type="button" className="oa-more" onClick={() => void feed.loadOlder()} disabled={feed.loadingMore}>
      {feed.loadingMore ? "Loading…" : "Load older"} <ChevronDown aria-hidden="true" />
    </button>
  </>;
}

function Reference({ entry, open }: { entry: ProjectActivityEntry; open: OpenEntry }) {
  const ref = entry.target_ref ?? entry.ticket_ref;
  if (!ref) return null;
  return <button type="button" className="oa-ref" aria-label={`Open ${ref}`}
    title={`${ref} · ${entry.summary}`} onClick={() => open(entry)}>{ref}</button>;
}

function BatchMembers({ projectId, batchId, fetcher, open }: {
  projectId: string; batchId: string; fetcher?: ProjectActivityFetcher; open: OpenEntry;
}) {
  const feed = useProjectActivity(projectId, { overview: "everything", batchId, fetcher });
  return <div className="oa-members">
    {feed.loading && <span role="status">Loading changes…</span>}
    {feed.error && <button type="button" onClick={() => void feed.refresh()}>Retry loading changes</button>}
    {feed.items.map(entry => entry.target_ref ? <Reference key={entry.id} entry={entry} open={open} /> :
      <span key={entry.id} title={entry.summary}>{entry.summary}</span>)}
    <Pager feed={feed} />
  </div>;
}

function ActivityList({ projectId, mode, fetcher, open }: {
  projectId: string; mode: Mode; fetcher?: ProjectActivityFetcher; open: OpenEntry;
}) {
  const feed = useProjectActivity(projectId, { overview: mode, limit: 50, fetcher });
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const rows = all ? feed.items : feed.items.slice(0, 7);
  return <>
    {feed.error && <div className="oa-empty" role="status">{feed.error}
      <button type="button" onClick={() => void feed.refresh()}>Retry</button></div>}
    {!rows.length && !feed.error && <div className="oa-empty" role="status">
      {feed.loading ? "Loading activity…" : mode === "key" ? "No key changes yet" : "No activity yet"}
    </div>}
    {rows.length > 0 && <ul className="oa-list">
      {rows.map(entry => {
        const batch = entry.batch_id;
        const expandedRow = !!batch && expanded === batch;
        const [mark, Icon] = MARKS[entry.kind] ?? MARKS.minor;
        const avatar = <span className="oa-avatar" title={entry.actor}><Identicon seed={entry.actor} /></span>;
        const glyph = <span className="oa-glyph" data-kind={entry.kind} title={mark} aria-label={mark}><Icon /></span>;
        const age = <time className="oa-age" dateTime={new Date(entry.created_at).toISOString()}
          title={formatExactActivityTime(entry.created_at)}>{formatRelativeTime(entry.created_at)}</time>;
        return <li key={entry.id}>
          {batch ? <>
            <button type="button" className="oa-row oa-batch" aria-expanded={expandedRow}
              onClick={() => setExpanded(expandedRow ? null : batch)}>
              {avatar}{glyph}<span className="oa-text">{entry.summary}</span>
              <span className="oa-ref">{entry.batch_size}{expandedRow ? <ChevronUp /> : <ChevronDown />}</span>{age}
            </button>
            {expandedRow && <BatchMembers key={batch} {...{ projectId, fetcher, open }} batchId={batch} />}
          </> : <div className="oa-row" data-kind={entry.kind}>
            {avatar}{glyph}<span className="oa-text" title={entry.summary}>{entry.summary}</span>
            <span><Reference entry={entry} open={open} /></span>{age}
          </div>}
        </li>;
      })}
    </ul>}
    {(feed.items.length > 7 || feed.hasMore || all) && <button type="button" className="oa-more"
      aria-expanded={all} onClick={() => { setAll(!all); setExpanded(null); }}>
      {all ? "Show less" : feed.hasMore ? "See all" : `See all ${feed.items.length}`}
      {all ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
    </button>}
    {all && <Pager feed={feed} />}
  </>;
}

function ProjectActivity({ projectId, onOpenDecision, onOpenThread, onOpenTask, fetcher }: Props) {
  const [mode, setMode] = useState<Mode>("key");
  const hostOpenTask = useOpenTaskTabOptional();
  function open(entry: ProjectActivityEntry) {
    if (entry.target_kind === "decision") onOpenDecision?.(entry.target_ref ?? entry.target_id);
    else if (entry.target_kind === "thread") onOpenThread?.(entry.target_id);
    else if (entry.target_kind === "ticket" && entry.ticket_ref) (onOpenTask ?? hostOpenTask)?.(entry.ticket_ref);
  }
  return <section className="overview-activity" aria-label="Activity">
    <header><Clock3 aria-hidden="true" /><h2>What changed</h2>
      <div className="oa-mode" role="group" aria-label="Activity filter">
        <button type="button" aria-pressed={mode === "key"} onClick={() => setMode("key")}>Key</button>
        <button type="button" aria-pressed={mode === "everything"} onClick={() => setMode("everything")}>Everything</button>
      </div>
    </header>
    <ActivityList key={mode} {...{ projectId, mode, fetcher, open }} />
  </section>;
}

// A new project or filter starts a new cursor chain and immediately retires its predecessor's rows.
export function OverviewActivity(props: Props) {
  return <ProjectActivity key={props.projectId} {...props} />;
}
