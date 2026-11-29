import { AgentHealthGroup, NeedsYouGroupHeading, SubjectDiscussionProvider, WaitingAgentGroup } from "@/ui/extensions/host";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Archive, ChevronDown, Clock3, PanelRightOpen } from "lucide-react";
import { Chip, PanelSurface, SectionHeader, TicketPresenter } from "@/ui/design/patterns";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { ProjectNeedActions } from "./ProjectNeedActions";
import { ProjectNeedEmpty, ProjectNeedHeading, ProjectNeedReceipt, ProjectNeedRow } from "./ProjectNeedPresentation";
import {
  readNeedReceipts,
  recordNeed,
  useNeedReceipts,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";
import { ProjectsHomeProjectMark } from "./ProjectsHomeCards";
import { consumeWaitingRequestLanding, useWaitingRequestLanding } from "./waitingRequestNavigation";
import "./ProjectsHomeNeeds.css";

export { buildProjectsHomeNeeds, usePendingProjectsHomeKeys, type ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
export type { ProjectsHomeArchivePrompt } from "./ProjectsHomeCardsModel";

type Scope = "queue" | "card";
type NeedsContext = {
  rows: readonly ProjectsHomeNeed[];
  receipts: ReturnType<typeof readNeedReceipts>;
  open: string | null;
  toggle: (id: string, scope: Scope) => void;
  setOpen: (id: string | null, scope: Scope) => void;
  side: (key: string) => void;
};
const Context = createContext<NeedsContext | null>(null);
const useNeeds = () => {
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
function NeedReceipt({ receipt }: { receipt: NeedsContext["receipts"][number] }) {
  return <ProjectNeedReceipt projectMark={<ProjectMark row={receipt.row}/>}
    label={`${receipt.row.ref || receipt.row.title} · ${receipt.label}`} undo={receipt.undo ? () => void receipt.undo?.() : undefined}/>;
}
function NeedRow({ row, scope }: { row: ProjectsHomeNeed; scope: Scope }) {
  const ctx = useNeeds();
  const receipt = ctx.receipts.find((entry) => entry.row.key === row.key);
  const key = scope + "/" + row.key;
  if (receipt) return <li><NeedReceipt receipt={receipt}/></li>;
  return <ProjectNeedRow row={row} open={ctx.open === key} now={Date.now()} toggle={() => ctx.toggle(key, scope)}
    label={row.project.name + ", " + row.title} projectMark={<ProjectMark row={row}/>}
    trailing={<IconButton className="ph-need-side" variant="ghost" size="icon-xs"
      aria-label={`Open ${row.title} in the side panel`} title="Open in the side panel" onClick={() => ctx.side(row.key)}>
      <PanelRightOpen aria-hidden="true"/>
    </IconButton>}>
    <Detail key={row.key} row={row}/>
  </ProjectNeedRow>;
}

export function ProjectsHomeNeeds({
  scope,
  projectId,
  unknown = false,
  requests = [],
  alerts = [],
  active = false,
}: {
  scope: Scope;
  projectId?: string;
  unknown?: boolean;
  requests?: readonly WaitingAgentRequest[];
  /** Agent health alerts (setup screens, unreachable agents): the global queue only. */
  alerts?: readonly AgentHealthAlert[];
  active?: boolean;
}) {
  const ctx = useNeeds();
  const [more, setMore] = useState(false);
  const heading = useId();
  const landing = useWaitingRequestLanding();
  const focusRequest = scope === "queue" && active ? landing : null;
  const requestPrefix = scope + "/request/";
  const focusKey = focusRequest && requests.some((request) => request.key === focusRequest.key)
    ? focusRequest.key : null;
  useEffect(() => {
    if (!focusRequest) return;
    if (focusKey) ctx.setOpen(requestPrefix + focusKey, scope);
    consumeWaitingRequestLanding(focusRequest);
  }, [ctx.setOpen, focusKey, focusRequest, requestPrefix, scope]);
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
  const limit = scope === "queue" && !more ? 6 : all.length;
  const shown = all.slice(0, limit);
  const selected = all.find((row) => scope + "/" + row.key === ctx.open);
  if (selected && !shown.includes(selected)) shown[shown.length - 1] = selected;
  return (
    <section
      className="ph-needs"
      aria-labelledby={scope === "queue" ? heading : undefined}
      aria-label={scope === "card" ? "Needs you in this project" : undefined}
    >
      {scope === "queue" && <ProjectNeedHeading id={heading} count={total + requests.length + alerts.length} partial={unknown}/>}
      <WaitingAgentGroup
        requests={requests}
        focusRequest={focusRequest ?? undefined}
        openKey={focusKey ?? (ctx.open?.startsWith(requestPrefix) ? ctx.open.slice(requestPrefix.length) : null)}
        onOpenChange={(key) => ctx.setOpen(key ? requestPrefix + key : null, scope)}
      />
      <AgentHealthGroup alerts={alerts} />
      {!!all.length && <NeedsYouGroupHeading kind="decisions" count={total} />}
      {(all.length > 0 || (!requests.length && !alerts.length)) && <PanelSurface className="project-need-panel">
        {all.length ? (
          <ul>
            {shown.map((row) => (
              <NeedRow key={row.key} row={row} scope={scope} />
            ))}
          </ul>
        ) : (
          <ProjectNeedEmpty clear={!unknown}>{unknown ? "Waiting for project activity" : "Nothing needs you"}</ProjectNeedEmpty>
        )}
        {scope === "queue" && all.length > 6 && (
          <Button variant="ghost" size="xs"
            className="ph-need-more"
            type="button"
            aria-expanded={more}
            aria-label={more ? "Show fewer" : `Show ${all.length - 6} more`}
            onClick={() => setMore(!more)}
          >
            {more ? "Show fewer" : `+${all.length - 6}`}
            <ChevronDown aria-hidden="true" />
          </Button>
        )}
      </PanelSurface>}
    </section>
  );
}

export function ProjectsHomeNeedDetail({ itemKey }: { itemKey: string }) {
  const ctx = useNeeds();
  const receipt = ctx.receipts.find((entry) => entry.row.key === itemKey);
  if (receipt) return <NeedReceipt receipt={receipt} />;
  const row = ctx.rows.find((entry) => entry.key === itemKey);
  if (!row) return <ProjectNeedEmpty>This item no longer needs you.</ProjectNeedEmpty>;
  const content = (
    <article className="ph-need-inspector">
      <SectionHeader as="header">
        <span className="ph-need-inspector-meta">
          <ProjectMark row={row} />
          <span>{row.project.name}</span>
          {row.ref && <Chip>{row.ref}</Chip>}
        </span>
        <h2>{row.title}</h2>
        {row.askedBy && (
          <span className="ph-need-inspector-who">
            <Identicon seed={row.askedBy} />
            <span>{row.askedBy}</span>
          </span>
        )}
      </SectionHeader>
      <Detail key={row.key} row={row} />
    </article>
  );
  return row.body.kind === "ticket" || row.body.kind === "install"
    ? <TicketPresenter variant="card">{content}</TicketPresenter> : content;
}

function Detail({ row }: { row: ProjectsHomeNeed }) {
  if (row.body.kind !== "archive") return <ProjectNeedActions row={row}/>;
  const prompt = row.body.prompt;
  return <div className="project-need-detail">
    <p><Clock3/> Last activity {prompt.quietDays} days ago</p>
    <div className="project-need-actions">
      <Button variant="outline" size="sm" onClick={() => void recordNeed(row, "Archived", prompt.archive)}>
        <Archive/>Archive
      </Button>
      <Button variant="outline" size="sm" title="Ask again in five days"
        onClick={() => void recordNeed(row, "Kept · asks again in 5 days", prompt.keep)}>
        <Clock3/>Keep
      </Button>
    </div>
  </div>;
}
