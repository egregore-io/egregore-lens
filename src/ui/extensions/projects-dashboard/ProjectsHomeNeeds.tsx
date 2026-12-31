import { NeedsYouGroupHeading, SubjectDiscussionProvider, useHeldControlPressGuard } from "@/ui/extensions/host";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { PanelSurface } from "@/ui/design/patterns";
import { Button, Identicon } from "@/ui/design/primitives";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { AgentRequestCard, NeedsYouCard } from "./NeedsYouCard";
import { readyForReview } from "./ProjectNeedActions";
import { NeedCards } from "./NeedCards";
import { NeedDiscussions } from "./ProjectMatters";
import { ProjectNeedEmpty, ProjectNeedHeading } from "./ProjectNeedPresentation";
import {
  readNeedReceipts,
  useNeedReceipts,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";
import { ProjectsHomeProjectMark } from "./ProjectsHomeCards";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import "./ProjectsHomeNeeds.css";

export { buildProjectsHomeNeeds, usePendingProjectsHomeKeys, type ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
export type { ProjectsHomeArchivePrompt } from "./ProjectsHomeCardsModel";

type Scope = "queue" | "card";

const needLabels = {
  decision: "Open decisions", ready: "Needs oversight", ticket: "Tickets", install: "Install windows",
  discussion: "Questions", request: "Asked by agents", archive: "Archive prompts",
} as const;
function needKind({ body }: ProjectsHomeNeed): keyof typeof needLabels {
  return body.kind === "ticket" && readyForReview(body.ticket.status) ? "ready" : body.kind;
}
type NeedsContext = {
  rows: readonly ProjectsHomeNeed[];
  receipts: ReturnType<typeof readNeedReceipts>;
  open: string | null;
  toggle: (id: string, scope: Scope) => void;
  setOpen: (id: string | null, scope: Scope) => void;
  side: (key: string) => void;
};
const Context = createContext<NeedsContext | null>(null);
export const useNeeds = () => {
  const context = useContext(Context);
  if (!context) throw new Error("Projects Center needs its queue provider.");
  return context;
};

export function ProjectsHomeNeedsProvider({
  rows,
  onOpenItem,
  onExpand,
  resetKey,
  children,
}: {
  rows: readonly ProjectsHomeNeed[];
  onOpenItem: (key: string) => void;
  onExpand?: (scope: Scope) => void;
  resetKey?: string | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const lastReset = useRef(resetKey);
  const receipts = useNeedReceipts();
  useEffect(() => {
    if (lastReset.current !== resetKey) {
      // Opening a queue row also closes the card. Keep that newly opened queue row.
      if (resetKey || !open?.startsWith("queue/")) setOpen(null);
      lastReset.current = resetKey;
    }
  }, [resetKey, open]);
  const openIn = (id: string | null, scope: Scope) => {
    if (id) onExpand?.(scope);
    setOpen(id);
  };
  return (
    <SubjectDiscussionProvider><Context.Provider
      value={{
        rows,
        receipts,
        open,
        toggle: (id, scope) => openIn(id === open ? null : id, scope),
        setOpen: openIn,
        side: (key) => {
          setOpen(null);
          onOpenItem(key);
        },
      }}
    >
      {children}
    </Context.Provider></SubjectDiscussionProvider>
  );
}

function ProjectMark({ row }: { row: ProjectsHomeNeed }) {
  return <ProjectsHomeProjectMark project={row.project} />;
}
function NeedRow({ row, scope }: { row: ProjectsHomeNeed; scope: Scope }) {
  const ctx = useNeeds();
  const key = scope + "/" + row.key;
  return <li><NeedsYouCard row={row} now={Date.now()} inProject={scope === "card"} label={row.project.name + ", " + row.title}
    receipt={ctx.receipts.find((entry) => entry.row.key === row.key)} side={() => ctx.side(row.key)}
    open={ctx.open === key} toggle={() => ctx.toggle(key, scope)} /></li>;
}

/**
 * Gate 3 ruling (A-chat.md): agent health is not its own group. An
 * agent that cannot go on until you fix it sits in the same Needs you card,
 * after the approvals and questions, oldest first. Nothing is answered here:
 * Open goes to the agent's own lane.
 */
function HealthRows({ alerts, heading }: { alerts: readonly AgentHealthAlert[]; heading: boolean }) {
  if (!alerts.length) return null;
  const ordered = [...alerts].sort((a, b) => a.sinceMs - b.sinceMs || a.key.localeCompare(b.key));
  return (
    <>
      {heading && <NeedsYouGroupHeading kind="agents" count={ordered.length} />}
      <ul className="lens-waiting-rows ph-health-rows" data-testid="needs-you-health">
        {ordered.map((alert) => {
          const { name, seed } = alert.agent;
          return (
            <li key={alert.key} className="lens-waiting-row lens-health-row" data-kind={alert.kind}>
              <div className="lens-waiting-row-header">
                <div className="lens-waiting-row-toggle lens-health-row-main" title={alert.detail ?? alert.title}>
                  <span className="ph-manager"><Identicon seed={seed ?? name} />{name}</span>
                  <span className="ph-health-status">
                    {alert.kind === "setup" ? "Needs setup or sign-in" : "Not accepting input"}
                  </span>
                </div>
                {alert.open && (
                  <Button className="lens-health-row-open" size="sm" variant="outline"
                    aria-label={`Open ${name}’s lane`} title={`Open ${name}’s lane`} onClick={() => alert.open?.()}>
                    Open <ArrowRight aria-hidden="true" />
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function ProjectsHomeNeeds({
  scope,
  summary = false,
  portfolio = false,
  projectId,
  unknown = false,
  requests = [],
  alerts = [],
}: {
  scope: Scope;
  summary?: boolean;
  portfolio?: boolean;
  projectId?: string;
  unknown?: boolean;
  requests?: readonly WaitingAgentRequest[];
  /** Agent health alerts (setup screens, unreachable agents): the global queue only. */
  alerts?: readonly AgentHealthAlert[];
}) {
  const ctx = useNeeds();
  const [more, setMore] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [kind, setKind] = useState<keyof typeof needLabels | null>(null);
  const heading = useId();
  const [queueClosed, setQueueClosed] = useState(false);
  const pressGuard = useHeldControlPressGuard();
  const requestPrefix = scope + "/request/";
  const entries = new Map(ctx.rows.map((row) => [row.key, row]));
  for (const receipt of ctx.receipts) if (!entries.has(receipt.row.key)) entries.set(receipt.row.key, receipt.row);
  const all = [...entries.values()]
    .filter((row) => scope === "queue" || row.project.id === projectId)
    .sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
  const total =
    all.length -
    ctx.receipts.filter(
      (entry) => entries.has(entry.row.key) && (scope === "queue" || entry.row.project.id === projectId),
    ).length;
  const groups = new Map<keyof typeof needLabels, number>();
  const pending = new Set(ctx.receipts.map(entry => entry.row.key));
  for (const row of all) {
    const key = needKind(row);
    groups.set(key, (groups.get(key) ?? 0) + Number(!pending.has(row.key)));
  }
  const filter = kind && groups.has(kind) ? kind : null;
  const matching = filter ? all.filter(row => needKind(row) === filter) : all;
  const limit = scope === "queue" && !more ? 6 : matching.length;
  const shown = matching.slice(0, limit);
  const selected = matching.find((row) => scope + "/" + row.key === ctx.open);
  // Automatic summaries must never hide agent requests or pending undo receipts.
  const summarize = summary && scope === "queue" && groups.size > 1 && !unknown
    && !requests.length && !alerts.length && !pending.size;
  const closed = portfolio && queueClosed;
  useEffect(() => {
    if (!total && !alerts.length && !requests.length) setQueueClosed(false);
  }, [total, alerts.length, requests.length]);
  const collapsed = summarize && !expanded && !filter && !selected;
  // Project-specific undo receipts are included in all, even after the item leaves the queue.
  if (!all.length && !requests.length && !alerts.length) {
    if (portfolio && !pending.size) return null;
    if (scope === "card" && !unknown) return null;
  }
  if (selected && !shown.includes(selected)) shown[shown.length - 1] = selected;
  return (
    <section
      className="ph-needs"
      aria-labelledby={scope === "queue" ? heading : undefined}
      aria-label={scope === "card" ? "Needs you in this project" : undefined}
    >
      {portfolio && <PortfolioQueue rows={all} unknown={unknown} count={total + requests.length + alerts.length}
        heading={heading} selected={selected} closed={closed} toggle={() => setQueueClosed(!closed)} />}
      {!portfolio && scope === "queue" && <ProjectNeedHeading id={heading} count={total + requests.length + alerts.length} partial={unknown}
        action={summarize && <Button variant="ghost" size="xs" className="ph-see-all" aria-expanded={!collapsed}
          onClick={() => {
            if (selected) ctx.toggle(scope + "/" + selected.key, scope);
            setKind(null);
            setExpanded(collapsed || !!filter);
            setMore(collapsed || !!filter);
          }}>{collapsed || filter ? "See all" : "Show less"}</Button>} />}
      {/* Keep unanswered agent drafts mounted while the portfolio is folded. */}
      <div className="ph-agent-requests" hidden={closed}>
        {requests.length > 0 && <section aria-label="Agents waiting">
          <NeedsYouGroupHeading kind="agents" count={requests.length} />
          <NeedCards keys={requests.map(({ key }) => key)} open={ctx.open}>
            {[...requests].sort((a, b) => a.openedAtMs - b.openedAtMs).map((request) => <li key={request.key}>
              <AgentRequestCard request={request} now={Date.now()} inProject={scope === "card"} pressGuard={pressGuard}
                open={ctx.open === requestPrefix + request.key} toggle={() => ctx.toggle(requestPrefix + request.key, scope)} />
            </li>)}
          </NeedCards>
        </section>}
        <HealthRows alerts={alerts} heading={!requests.length && total > 0} />
      </div>
      {!portfolio && !!all.length && !collapsed && <NeedsYouGroupHeading kind="decisions" count={total} />}
      {!portfolio && scope === "queue" && groups.size > 1 && <div className="ph-need-kinds" role="group" aria-label="Filter by request">
        {[...groups].map(([key, count]) => <Button key={key} size="xs" variant={filter === key ? "quiet" : "ghost"}
          aria-pressed={filter === key} onClick={() => { setKind(filter === key ? null : key); setMore(false); }}>
          {needLabels[key]} · {count}
        </Button>)}
      </div>}
      {!portfolio && !collapsed && (all.length > 0 || (!requests.length && !alerts.length)) && <PanelSurface variant="flush" className="project-need-panel">
        {all.length ? (
          <NeedDiscussions rows={shown}><NeedCards keys={shown.map(({ key }) => key)} answered={ctx.receipts.map(({ row }) => row.key)} open={ctx.open}>
            {shown.map((row) => (
              <NeedRow key={row.key} row={row} scope={scope} />
            ))}
          </NeedCards></NeedDiscussions>
        ) : (
          <ProjectNeedEmpty clear={!unknown}>{unknown ? "Waiting for project activity" : "Nothing needs you"}</ProjectNeedEmpty>
        )}
        {scope === "queue" && matching.length > 6 && (
          <Button variant="ghost" size="xs"
            className="ph-need-more"
            type="button"
            aria-expanded={more}
            aria-label={more ? "Show fewer" : `Show ${matching.length - 6} more`}
            onClick={() => setMore(!more)}
          >
            {more ? "Show fewer" : `+${matching.length - 6}`}
            <ChevronDown aria-hidden="true" />
          </Button>
        )}
      </PanelSurface>}
    </section>
  );
}

function PortfolioQueue({ rows, count, unknown, heading, selected, closed, toggle }: {
  closed: boolean; toggle(): void;
  rows: ProjectsHomeNeed[]; count: number; unknown: boolean; heading: string; selected?: ProjectsHomeNeed;
}) {
  const ctx = useNeeds();
  const pending = new Set(ctx.receipts.map(receipt => receipt.row.key));
  const live = rows.filter(row => !pending.has(row.key));
  const index = Math.max(0, live.findIndex(row => row === selected));
  const current = live[index];
  const choose = (offset: number) => ctx.setOpen("queue/" + live[(index + offset + live.length) % live.length].key, "queue");
  return <div className="ph-desk">
    {count > 0 && <header className="ph-requests-heading">
      <h2>
      <button type="button" id={heading} aria-expanded={!closed} onClick={toggle}>
        {closed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}Needs you
        <span>{count}{unknown && "+"}</span>
      </button>
      </h2>
      {!closed && live.length > 1 && <div className="ph-pager">
        <button type="button" aria-label="Previous request" onClick={() => choose(-1)}><ChevronLeft size={17}/></button>
        <small>{index + 1} / {live.length}</small>
        <button type="button" aria-label="Next request" onClick={() => choose(1)}><ChevronRight size={17}/></button>
      </div>}
    </header>}
    {!closed && current && <div className="ph-requests">
      <div className="ph-queue">
        {live.map((row, i) => <button type="button" key={row.key} aria-pressed={row === current}
          onClick={() => choose(i - index)} aria-label={row.project.name + ", " + row.title}>
          <ProjectMark row={row}/><span><strong>{row.title}</strong>
            <small>{row.project.name} · {needLabels[needKind(row)]} · {formatRelativeTime(row.since)}</small></span>
          <ChevronRight size={16}/>
        </button>)}
      </div>
      <NeedDiscussions rows={live}><NeedsYouCard key={current.key} row={current} now={Date.now()} side={() => ctx.side(current.key)} /></NeedDiscussions>
    </div>}
    {!closed && ctx.receipts.length > 0 && <div className="needs-you-cards">{ctx.receipts.map(receipt => <NeedsYouCard key={receipt.row.key}
      row={receipt.row} receipt={receipt} side={() => ctx.side(receipt.row.key)} now={Date.now()} open={false} />)}</div>}
  </div>;
}

export function ProjectsHomeNeedDetail({ itemKey }: { itemKey: string }) {
  const ctx = useNeeds();
  const receipt = ctx.receipts.find((entry) => entry.row.key === itemKey);
  const row = ctx.rows.find((entry) => entry.key === itemKey) ?? receipt?.row;
  if (!row) return <ProjectNeedEmpty>This item no longer needs you.</ProjectNeedEmpty>;
  return <NeedDiscussions rows={[row]}><NeedsYouCard key={row.key} row={row} receipt={receipt} now={Date.now()} /></NeedDiscussions>;
}
