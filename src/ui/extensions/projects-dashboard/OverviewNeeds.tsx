import { SubjectDiscussionProvider } from "@/ui/extensions/host";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MessageSquareWarning } from "lucide-react";
import { PanelSurface } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { ProjectNeedEmpty, ProjectNeedHeading, ProjectNeedReceipt, ProjectNeedRow } from "./ProjectNeedPresentation";
import {
  currentActionItemsVisit,
  NeedsYouGroupHeading,
  useActionColumnScopes,
  useActionColumnsRevision,
  projectActionables,
  WaitingAgentGroup,
  type PersistedActionItem,
  type ProjectDetail,
} from "@/ui/extensions/host";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import { ProjectNeedActions } from "./ProjectNeedActions";
import {
  buildProjectsHomeNeeds,
  canUndoDecision,
  readNeedReceipts,
  subscribeNeedReceipts,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import { useProjectWaitingRequests, type ProjectDetailWitness } from "./projectWaitingRequests";
import "./OverviewNeeds.css";

type Input = {
  projectId: string;
  detail: ProjectDetail | null;
  detailWitness?: ProjectDetailWitness;
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  decisions: ProjectOpenDecisions;
  discussionThreads?: readonly ProjectTaskCommentThread[] | null;
};

/** The section and header consume the same project-scoped rows, including active Undo receipts. */
export function useOverviewNeeds({
  projectId,
  detail,
  detailWitness,
  actions,
  actionsUnavailable,
  decisions,
  discussionThreads,
}: Input) {
  useActionColumnScopes([projectId]);
  const columnsRevision = useActionColumnsRevision();
  const visit = currentActionItemsVisit();
  const allReceipts = useSyncExternalStore(subscribeNeedReceipts, readNeedReceipts, readNeedReceipts);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  const view = decisions.view;
  const entries = view.state === "current" || view.state === "stale" ? view.decisions : null;
  const name = detail?.project.id === projectId ? detail.project.name : null;
  const requests = useProjectWaitingRequests(projectId, detail, detailWitness);
  const rows = useMemo(() => {
    const tickets = actionsUnavailable ? [] : actions;
    const items = projectActionables({
      projectId,
      now,
      tickets,
      decisions: entries?.filter((entry) => entry.projectId === projectId) ?? [],
      discussions: discussionThreads ?? [],
    });
    return buildProjectsHomeNeeds({ project: { id: projectId, name: name ?? "" }, items, tickets, decisions });
  }, [
    actions,
    actionsUnavailable,
    columnsRevision,
    decisions,
    discussionThreads,
    entries,
    name,
    now,
    projectId,
    visit,
  ]);

  const receipts = allReceipts.filter(
    (receipt) => receipt.visit === visit && receipt.row.project.id === projectId &&
      (receipt.row.body.kind !== "decision" || canUndoDecision(receipt.row.body.source, decisions)),
  );
  const shown = new Map(rows.map((row) => [row.key, row]));
  for (const receipt of receipts) shown.set(receipt.row.key, receipt.row);
  const unknown =
    actionsUnavailable ||
    discussionThreads == null ||
    view.state !== "current" ||
    view.decisions.length < view.openTotal;
  return {
    name,
    unknown,
    count: shown.size - receipts.length + requests.length,
    requests,
    rows: [...shown.values()].sort((a, b) => a.since - b.since || a.key.localeCompare(b.key)),
    receipts,
    decisions,
    now,
  };
}

type OverviewNeedsView = ReturnType<typeof useOverviewNeeds>;
export function ProjectNeedsTab(props: Input) {
  const needs = useOverviewNeeds(props);
  return <OverviewNeeds needs={needs} full />;
}

function NeedRow({
  row,
  receipt,
  decisions,
  open,
  now,
  toggle,
}: {
  row: ProjectsHomeNeed;
  receipt: OverviewNeedsView["receipts"][number] | undefined;
  decisions: ProjectOpenDecisions;
  open: boolean;
  now: number;
  toggle(): void;
}) {
  if (receipt) return <li><ProjectNeedReceipt label={`${row.ref || row.title} · ${receipt.label}`}
    undo={receipt.undo ? () => void receipt.undo?.(decisions) : undefined}/></li>;
  return <ProjectNeedRow row={row} open={open} now={now} label={[row.ref, row.title].filter(Boolean).join(" ")} toggle={toggle}>
    <ProjectNeedActions row={row}/>
  </ProjectNeedRow>;
}

const PREVIEW_SIZE = 5;

export function OverviewNeeds({ needs, full = false, phone = false, onSeeAll }: {
  needs: OverviewNeedsView; full?: boolean; phone?: boolean; onSeeAll?(): void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const limit = phone ? 3 : PREVIEW_SIZE;
  const canExpand = !full && needs.count > limit;
  const preview = canExpand && !showAll;
  // Match WaitingAgentGroup's oldest-first order before slicing. Receipts are
  // not open asks: always retain Undo, even for actions below the fold.
  const requests = preview && needs.requests.length > limit
    ? [...needs.requests].sort((a, b) => a.openedAtMs - b.openedAtMs).slice(0, limit)
    : needs.requests;
  const receipts = new Map(needs.receipts.map(receipt => [receipt.row.key, receipt]));
  let remaining = limit - requests.length;
  const rows = preview
    ? needs.rows.filter(row => receipts.has(row.key) || remaining-- > 0)
    : needs.rows;
  const requestPrefix = "request/";
  const committed = !!expanded && needs.receipts.some((receipt) => receipt.row.key === expanded);
  useEffect(() => {
    if (committed) setExpanded(null);
  }, [committed]);
  return (
    <SubjectDiscussionProvider><PanelSurface variant="flush" className="project-need-panel pov-needs" role="region" aria-label="Needs you">
      <ProjectNeedHeading variant="widget" count={needs.count} partial={needs.unknown}
        leading={!phone && <MessageSquareWarning aria-hidden="true"/>}
        action={onSeeAll && <Button variant="ghost" size="sm" aria-label="See all needs" onClick={onSeeAll}>See all</Button>}/>
      <WaitingAgentGroup
        requests={requests}
        openKey={expanded?.startsWith(requestPrefix) ? expanded.slice(requestPrefix.length) : null}
        onOpenChange={(key) => setExpanded(key ? requestPrefix + key : null)}
      />
      {!!rows.length && (!phone || !!requests.length) && <NeedsYouGroupHeading kind="decisions" count={rows.length - receipts.size} />}
      {rows.length ? (
        <ul>
          {rows.map((row) => (
            <NeedRow
              key={row.key}
              row={row}
              open={expanded === row.key}
              decisions={needs.decisions}
              receipt={receipts.get(row.key)}
              now={needs.now}
              toggle={() => setExpanded(expanded === row.key ? null : row.key)}
            />
          ))}
        </ul>
      ) : needs.requests.length ? null : (
        <ProjectNeedEmpty clear={!needs.unknown}>
          {needs.unknown
            ? "Project activity is unavailable"
            : needs.name
              ? "Nothing needs you in " + needs.name
              : "Nothing needs you"}
        </ProjectNeedEmpty>
      )}
      {canExpand && !phone && <Button variant="ghost" size="xs" aria-expanded={showAll}
        onClick={() => setShowAll(!showAll)}>
        {showAll ? "Show fewer" : "Show all " + needs.count}
      </Button>}
    </PanelSurface></SubjectDiscussionProvider>
  );
}
