import { StackMotion } from "@/ui/design/motion/StackMotion";
import { useRef, useState } from "react";
import {
  Ban, Check, ChevronDown, ChevronUp, Circle, Clock3, Eye, List, MessageSquare,
  PackageCheck, Pause, ShieldCheck, TriangleAlert, type LucideIcon,
} from "lucide-react";
import { Button, Identicon } from "@/ui/design/primitives";
import {
  Chip, EmptyState, LoadingPlaceholder, PanelSurface, Pill, PillGroup,
  Row, SectionHeaderCount, StatusBadge, StyledRow, activityTone,
} from "@/ui/design/patterns";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { openReferenceOverlay, useOpenTaskTabOptional, type ProjectActivityEntry } from "@/ui/extensions/host";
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
    <Button size="xs" variant="ghost" className="oa-more" onClick={() => void feed.loadOlder()} disabled={feed.loadingMore}>
      {feed.loadingMore ? "Loading…" : "Load older"} <ChevronDown aria-hidden="true" />
    </Button>
  </>;
}

function Reference({ entry, open }: { entry: ProjectActivityEntry; open: OpenEntry }) {
  const ref = entry.target_ref ?? entry.ticket_ref;
  if (!ref) return null;
  return <Chip asChild className="oa-ref">
    <Button variant="outline" size="xs" aria-label={`Open ${ref}`}
      title={`${ref} · ${entry.summary}`} onClick={() => open(entry)}>{ref}</Button>
  </Chip>;
}

function BatchMembers({ projectId, batchId, fetcher, open }: {
  projectId: string; batchId: string; fetcher?: ProjectActivityFetcher; open: OpenEntry;
}) {
  const feed = useProjectActivity(projectId, { overview: "everything", batchId, fetcher });
  return <div className="oa-members">
    {feed.loading && <LoadingPlaceholder label="Loading changes…" />}
    {feed.error && <Button variant="ghost" size="xs" onClick={() => void feed.refresh()}>Retry loading changes</Button>}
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
  const list = useRef<HTMLUListElement>(null);
  const rows = all ? feed.items : feed.items.slice(0, 6);
  return <>
    {feed.error && <EmptyState className="oa-empty" role="status">{feed.error}
      <Button variant="ghost" size="xs" onClick={() => void feed.refresh()}>Retry</Button>
    </EmptyState>}
    {!rows.length && !feed.error && (feed.loading
      ? <LoadingPlaceholder className="oa-empty" label="Loading activity…" />
      : <EmptyState className="oa-empty" role="status">{mode === "key" ? "No key changes yet" : "No activity yet"}</EmptyState>)}
    <StackMotion within={list} news="first" list={mode} stamp={rows.map(({ id }) => id).join("\n")} />
    {rows.length > 0 && <ul ref={list} className="oa-list">
      {rows.map(entry => {
        const batch = entry.batch_id;
        const expandedRow = !!batch && expanded === batch;
        const [mark, Icon] = MARKS[entry.kind] ?? MARKS.minor;
        const avatar = <span className="oa-avatar" title={entry.actor}><Identicon tone="neutral" seed={entry.actor} /></span>;
        const glyph = <StatusBadge className="oa-glyph" data-activity-tone={activityTone(entry.kind)} title={mark} aria-label={mark}>
          <Icon aria-hidden="true" />
        </StatusBadge>;
        const age = <time className="oa-age" dateTime={new Date(entry.created_at).toISOString()}
          title={formatExactActivityTime(entry.created_at)}>{formatRelativeTime(entry.created_at)}</time>;
        return <li key={entry.id}>
          {batch ? <>
            <StyledRow as="button" density="compact" className="oa-row" aria-expanded={expandedRow}
              onClick={() => setExpanded(expandedRow ? null : batch)}>
              {avatar}{glyph}<span className="oa-text">{entry.summary}</span>
              <Chip className="oa-ref">{entry.batch_size}{expandedRow ? <ChevronUp /> : <ChevronDown />}</Chip>{age}
            </StyledRow>
            {expandedRow && <BatchMembers key={batch} {...{ projectId, fetcher, open }} batchId={batch} />}
          </> : <Row className="oa-row" data-kind={entry.kind}>
            {avatar}{glyph}<span className="oa-text" title={entry.summary}>{entry.summary}</span>
            <span><Reference entry={entry} open={open} /></span>{age}
          </Row>}
        </li>;
      })}
    </ul>}
    {(feed.items.length > 6 || feed.hasMore || all) && <Button size="xs" variant="ghost" className="oa-more"
      aria-expanded={all} onClick={() => { setAll(!all); setExpanded(null); }}>
      {all ? "Show less" : feed.hasMore ? "See all" : `See all ${feed.items.length}`}
      {all ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
    </Button>}
    {all && <Pager feed={feed} />}
  </>;
}

function ProjectActivity({ projectId, onOpenDecision, onOpenThread, onOpenTask, fetcher }: Props) {
  const [mode, setMode] = useState<Mode>("key");
  const tab = useOpenTaskTabOptional();
  const hostOpenTask = (alias: string) => {
    if (!openReferenceOverlay({ kind: "ticket", alias })) tab?.(alias);
  };
  function open(entry: ProjectActivityEntry) {
    if (entry.target_kind === "decision") onOpenDecision?.(entry.target_ref ?? entry.target_id);
    else if (entry.target_kind === "thread") onOpenThread?.(entry.target_id);
    else if (entry.target_kind === "ticket" && entry.ticket_ref) (onOpenTask ?? hostOpenTask)?.(entry.ticket_ref);
  }
  return <PanelSurface variant="flush" className="overview-activity" role="region" aria-label="Activity">
    <SectionHeaderCount variant="widget" as="header" className="oa-head" title="What changed" titleAs="h2" count={null}
      leading={<Clock3 aria-hidden="true" />}>
      <PillGroup className="oa-mode" role="group" aria-label="Activity filter">
        {(["key", "everything"] as const).map(option => <Pill key={option} active={mode === option}>
          <Button variant="quiet" size="xs" aria-pressed={mode === option} onClick={() => setMode(option)}>
            {option === "key" ? "Key" : "Everything"}
          </Button>
        </Pill>)}
      </PillGroup>
    </SectionHeaderCount>
    <ActivityList key={mode} {...{ projectId, mode, fetcher, open }} />
  </PanelSurface>;
}

// A new project or filter starts a new cursor chain and immediately retires its predecessor's rows.
export function OverviewActivity(props: Props) {
  return <ProjectActivity key={props.projectId} {...props} />;
}
