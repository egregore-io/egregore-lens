// v23/v27 Overview at a glance (C-011 to C-014, Visitor's answer on the three
// live sections): four tiles under the hero, Needs you, Metrics (folded),
// Active work & tracks, then Activity (folded, remembered per project).
import { useId, useState } from "react";
import { needsOversight } from "@/runtime/types/boardStatus";
import { ChevronDown } from "lucide-react";
import { Button, Identicon } from "@/ui/design/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import { activityTone } from "@/ui/design/patterns";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  actionColumnOf,
  actionColumnsFor,
  countedActionItems,
  createExtensionStorage,
  humanActionOwnerLabel,
  knownActionItemKind,
  useTicketOwnerDisplay,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import type { OverviewFleet } from "./OverviewRightColumn";
import type { DecidedView } from "./projectDecisions";
import { OverviewActivity } from "./OverviewActivity";
import { useProjectActivity } from "./useProjectActivity";
import "./control-center-tabs.css";
import "./OverviewGlance.css";

const NAMES_SHOWN = 3;
const AGENT_ORDER = { waiting: 0, working: 1, online: 2, idle: 3 } as const;

function Tile({
  label,
  value,
  tone,
  description,
  children,
}: {
  label: string;
  value: string;
  tone?: "working" | "needs" | "review" | "neutral";
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <article className="lens-glance-tile" data-tone={tone} aria-label={description}>
      <header>
        <span className="lens-glance-tile-label">{label}</span>
        {tone && tone !== "neutral" ? <i className="lens-glance-tile-dot" aria-hidden="true" /> : null}
      </header>
      <strong className="lens-glance-tile-value" aria-hidden="true">{value}</strong>
      <div className="lens-glance-tile-sub">{children}</div>
    </article>
  );
}

function countLabel(value: number | null, partial: boolean): string {
  if (value === null || (partial && !value)) return "—";
  return `${value}${partial ? "+" : ""}`;
}

export function overviewTicketTiles(projectId: string, tickets: readonly PersistedActionItem[]) {
  const scoped = countedActionItems(tickets.filter((ticket) => ticket.egregoreProjectId === projectId));
  let open = 0, urgent = 0, blocked = 0, partial = false;
  const review: PersistedActionItem[] = [];
  for (const ticket of scoped) {
    const kind = knownActionItemKind(ticket);
    if (kind === null) {
      partial = true;
      continue;
    }
    if (kind === "done" || kind === "dropped") continue;
    open++;
    if (ticket.priority === "urgent") urgent++;
    if ((kind === "waiting" && ticket.status !== "paused") || ticket.blocked) blocked++;
    if (kind === "review" && !needsOversight(ticket.status) && ticket.status !== "ready_for_pm") review.push(ticket);
  }
  review.sort((a, b) => b.updatedAt - a.updatedAt);
  return { open, urgent, blocked, review, partial };
}

/** The four tiles: Active agents (with Working now folded in), Open tickets,
 *  In review, Context health. */
export function OverviewTiles({
  fleet,
  projectId,
  tickets,
  ticketsUnavailable,
  onOpenTicket,
}: {
  fleet: OverviewFleet;
  projectId: string;
  tickets: readonly PersistedActionItem[];
  ticketsUnavailable: boolean;
  onOpenTicket(id: string): void;
}) {
  const counts = overviewTicketTiles(projectId, tickets);
  // Counted from the Projects bar's Fleet sources (gate 2, fix 2): every agent
  // with a live dot there. One waiting on you is named first, then the working.
  const active = [...fleet.rows].sort((a, b) => AGENT_ORDER[a.state] - AGENT_ORDER[b.state]);
  const shown = active.slice(0, NAMES_SHOWN);
  const more = active.slice(NAMES_SHOWN);
  const agents = countLabel(fleet.active, fleet.sourceUnknown);
  const open = ticketsUnavailable ? "—" : countLabel(counts.open, counts.partial);
  const review = ticketsUnavailable ? "—" : countLabel(counts.review.length, counts.partial);
  return (
    <div className="lens-glance-tiles" role="group" aria-label="Project counts">
      <Tile
        label="Active agents"
        value={agents}
        tone={active.length ? "working" : "neutral"}
        description={agents === "—" ? "active agents unavailable" : `${agents} agents active`}
      >
        {shown.length ? (
          <span className="lens-glance-names">
            {shown.map((row, index) => (
              <span key={row.id} className="lens-glance-name">
                {index > 0 ? <span aria-hidden="true"> · </span> : null}
                <button type="button" disabled={!row.open} onClick={() => row.open?.()} title={row.text ?? row.name}>
                  {row.name}
                </button>
                {row.state === "waiting" ? (
                  <i className="lens-glance-wait" data-activity-tone={activityTone("waiting")} aria-label="waiting on you" />
                ) : null}
              </span>
            ))}
            {more.length ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className="lens-glance-more" aria-label={`${more.length} more agents`}>
                    +{more.length}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {more.map((row) => (
                    <DropdownMenuItem key={row.id} disabled={!row.open} onSelect={() => row.open?.()}>
                      {row.name}
                      {row.state === "waiting" ? " · waiting on you" : ""}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </span>
        ) : (
          <span>{fleet.sourceUnknown ? "Fleet unavailable" : "No agents active"}</span>
        )}
      </Tile>
      <Tile
        label="Open tickets"
        value={open}
        tone="neutral"
        description={open === "—" ? "open tickets unavailable" : `${open} open tickets`}
      >
        {ticketsUnavailable ? (
          <>
            <span aria-label="urgent unavailable">— urgent</span> · <span aria-label="blocked unavailable">— blocked</span>
          </>
        ) : (
          <>
            <span aria-label={`${counts.urgent} urgent`}>{counts.urgent} urgent</span> ·{" "}
            <span aria-label={`${counts.blocked} blocked`}>{counts.blocked} blocked</span>
          </>
        )}
      </Tile>
      <Tile
        label="In review"
        value={review}
        tone={counts.review.length ? "review" : "neutral"}
        description={review === "—" ? "in review unavailable" : `${review} in review`}
      >
        {!ticketsUnavailable && counts.review.length ? (
          <span className="lens-glance-names">
            {counts.review.slice(0, NAMES_SHOWN).map((ticket, index) => (
              <span key={ticket.id} className="lens-glance-name">
                {index > 0 ? <span aria-hidden="true"> · </span> : null}
                <button type="button" onClick={() => onOpenTicket(ticket.id)} title={ticket.title}>
                  {ticket.ref ?? ticket.title}
                </button>
              </span>
            ))}
          </span>
        ) : (
          <span>{ticketsUnavailable ? "Board unavailable" : "Nothing waiting for review"}</span>
        )}
      </Tile>
      <Tile label="Context health" value="—" tone="neutral" description="Context health not reported yet">
        Not reported yet
      </Tile>
    </div>
  );
}

const STAGE_KINDS = new Set(["active", "review", "waiting"]);

/** Active work & tracks: the project's tickets in flight, newest first. */
export function OverviewActiveWork({
  projectId,
  tickets,
  ticketsUnavailable,
  trackNames,
  onOpenTicket,
  now = Date.now(),
}: {
  projectId: string;
  tickets: readonly PersistedActionItem[];
  ticketsUnavailable: boolean;
  trackNames: ReadonlyMap<string, string>;
  now?: number;
  onOpenTicket(id: string): void;
}) {
  const columns = actionColumnsFor(projectId).columns
    .filter((column) => column.kind !== "dropped")
    .sort((a, b) => a.position - b.position);
  // Keep all active assignees visible even when the newest reviews fill the preview.
  const assigned: PersistedActionItem[] = [], other: PersistedActionItem[] = [];
  for (const ticket of countedActionItems(tickets.filter(ticket => ticket.egregoreProjectId === projectId))) {
    const kind = knownActionItemKind(ticket);
    if (kind === "active" && ticket.assignee?.type === "profile") assigned.push(ticket);
    else if (kind && STAGE_KINDS.has(kind)) other.push(ticket);
  }
  assigned.sort((a, b) => a.assignee.id.localeCompare(b.assignee.id) || b.updatedAt - a.updatedAt);
  other.sort((a, b) => b.updatedAt - a.updatedAt);
  const ownerDisplay = useTicketOwnerDisplay();
  const preview = [...assigned, ...other.slice(0, Math.max(0, 8 - assigned.length))];
  return (
    <section className="lens-glance-work" aria-label="Active work & tracks">
      <header className="lens-glance-section-head">
        <h2>Active work &amp; tracks</h2>
        <span className="lens-glance-count">{ticketsUnavailable ? "—" : assigned.length + other.length}</span>
        <span className="lens-glance-section-note">Tickets in flight and their stage</span>
      </header>
      {ticketsUnavailable ? (
        <p className="lens-glance-empty">Board unavailable.</p>
      ) : preview.length === 0 ? (
        <p className="lens-glance-empty">Nothing in flight.</p>
      ) : (
        <ul className="lens-glance-cards">
          {preview.map((ticket) => {
            const column = actionColumnOf(ticket);
            const at = column ? columns.findIndex((each) => each.id === column.id) : -1;
            const resolved = ticket.assignee?.id ? ownerDisplay(ticket.egregoreProjectId, ticket.assignee.id) : null;
            const who = resolved?.name || (ticket.owner && ticket.owner !== "agent" && ticket.owner !== "unassigned" ? humanActionOwnerLabel(ticket.owner) : "");
            const whoTitle = resolved?.title || who;
            const since = ticket.statusChangedAt;
            const track = ticket.trackId ? trackNames.get(ticket.trackId) : undefined;
            return (
              <li key={ticket.id}>
                <button type="button" className="lens-glance-card" onClick={() => onOpenTicket(ticket.id)}>
                  <span className="lens-glance-card-top">
                    {ticket.ref ? <span className="lens-glance-ref">{ticket.ref}</span> : null}
                    <span className="lens-glance-card-title">{ticket.title}</span>
                    {who && <span className="lens-glance-card-title" title={whoTitle}>{who}</span>}
                    {who ? (
                      <span className="lens-glance-card-who" title={whoTitle}>
                        <Identicon tone="neutral" seed={who} />
                      </span>
                    ) : null}
                  </span>
                  <span className="lens-glance-card-bottom">
                    <span
                      className="lens-glance-pips"
                      role="img"
                      aria-label={column ? `Stage ${at + 1} of ${columns.length}: ${column.name}` : "Stage unknown"}
                    >
                      {columns.map((each, index) => (
                        <i key={each.id} data-state={index < at ? "done" : index === at ? "now" : "todo"} />
                      ))}
                    </span>
                    <span className="lens-glance-card-meta">
                      {track ? `${track} · ` : ""}
                      {column?.name ?? "—"} · {since && since > 0
                        ? Math.max(0, Math.floor((now - since) / 60000)) + "m in phase"
                        : formatRelativeTime(ticket.updatedAt)}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** The ticket projection includes the active round, not a historical HOLD count. */
export function OverviewOutcomes({ projectId, tickets, decided, onOpenTicket }: {
  projectId: string;
  tickets: readonly PersistedActionItem[];
  decided: DecidedView;
  onOpenTicket(id: string): void;
}) {
  const recent = decided.state === "current" || decided.state === "stale" ? decided.decisions.slice(0, 3) : [];
  const held = countedActionItems(tickets.filter(ticket => ticket.egregoreProjectId === projectId))
    .filter(ticket => ticket.activeReview?.verdict?.toUpperCase() === "HOLD" && STAGE_KINDS.has(knownActionItemKind(ticket) ?? ""))
    .sort((a, b) => (b.activeReview!.holdCount ?? 1) - (a.activeReview!.holdCount ?? 1) || b.updatedAt - a.updatedAt);
  return <>
    {!!held.length && <section aria-label="Current holds">
      <header className="lens-glance-section-head"><h2>Current holds</h2><span className="lens-glance-count">{held.length}</span></header>
      <ul className="lens-glance-cards">
        {held.slice(0, 3).map(ticket => <li key={ticket.id}>
          <button type="button" className="lens-glance-card" onClick={() => onOpenTicket(ticket.id)}>
            <span className="lens-glance-card-top">
              <span className="lens-glance-ref">{ticket.ref}</span>
              <span className="lens-glance-card-title">{ticket.title}</span>
              <span className="lens-glance-card-meta">
                {(ticket.activeReview?.holdCount ?? 1) > 1 ? ticket.activeReview?.holdCount + " HOLDs" : "HOLD"} · round {ticket.activeReview?.round}
              </span>
            </span>
          </button>
        </li>)}
      </ul>
    </section>}
    {!!recent.length && <section className="lens-glance-recent" aria-label="Recent decisions">
      <header className="lens-glance-section-head"><h2>Recent decisions</h2>
        {decided.state === "stale" && <span className="lens-glance-section-note">Not current</span>}
      </header>
      {recent.map(decision => <details key={decision.id}>
        <summary><span className="lens-glance-ref">{decision.ref}</span> {decision.title}</summary>
        <p>{decision.answer}</p>
        {decision.note && <p>{decision.note}</p>}
      </details>)}
    </section>}
  </>;
}

const foldStorage = createExtensionStorage("projects-dashboard");
const ACTIVITY_FOLD_KEY = "overview:activity-open:v1";

function readActivityOpen(projectId: string): boolean {
  try {
    const value = foldStorage.readJson<unknown>(ACTIVITY_FOLD_KEY, {});
    return Boolean(value && typeof value === "object" && (value as Record<string, unknown>)[projectId] === true);
  } catch {
    return false;
  }
}

function writeActivityOpen(projectId: string, open: boolean): void {
  try {
    const value = foldStorage.readJson<unknown>(ACTIVITY_FOLD_KEY, {});
    const record = value && typeof value === "object" ? { ...(value as Record<string, boolean>) } : {};
    if (open) record[projectId] = true;
    else delete record[projectId];
    foldStorage.writeJson(ACTIVITY_FOLD_KEY, record);
  } catch {
    // The fold still changes for this visit.
  }
}

function startOfToday(now = Date.now()): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

/** Activity, last on the page and folded: one line ("Activity", today's
 *  count, how long ago the latest event was); open, the live feed unchanged.
 *  The fold is remembered per project. */
export function OverviewActivityFold({
  projectId,
  onOpenDecision,
  onOpenThread,
}: {
  projectId: string;
  onOpenDecision?(ref: string): void;
  onOpenThread?(threadId: string): void;
}) {
  const [open, setOpen] = useState(() => readActivityOpen(projectId));
  const bodyId = useId();
  const feed = useProjectActivity(projectId, { overview: "everything", limit: 50 });
  const today = startOfToday();
  const todayCount = feed.items.filter((entry) => entry.created_at >= today).length;
  const latest = feed.items[0]?.created_at;
  const summary = feed.error
    ? "unavailable"
    : feed.loading && !feed.items.length
      ? "loading…"
      : `${todayCount}${feed.hasMore && todayCount === feed.items.length ? "+" : ""} today${latest ? ` · latest ${formatRelativeTime(latest)}` : ""}`;
  return (
    <section className="lens-glance-fold lens-glance-activity" aria-label="Activity" data-open={open ? "true" : "false"}>
      <Button
        variant="ghost"
        className="lens-glance-fold-summary"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          setOpen(!open);
          writeActivityOpen(projectId, !open);
        }}
      >
        <span className="lens-glance-fold-title">Activity</span>
        <span className="lens-glance-fold-note">{summary}</span>
        <ChevronDown aria-hidden="true" className="lens-projects-metrics-chevron" />
      </Button>
      <div id={bodyId} hidden={!open}>
        {open ? <OverviewActivity projectId={projectId} onOpenDecision={onOpenDecision} onOpenThread={onOpenThread} /> : null}
      </div>
    </section>
  );
}
