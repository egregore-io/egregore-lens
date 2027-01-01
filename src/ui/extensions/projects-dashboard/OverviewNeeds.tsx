import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MessageSquareWarning } from "lucide-react";
import { PanelSurface } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { ProjectNeedEmpty, ProjectNeedHeading } from "./ProjectNeedPresentation";
import { AgentRequestCard, NeedsYouCard } from "./NeedsYouCard";
import { NeedCards } from "./NeedCards";
import { NeedDiscussions } from "./ProjectMatters";
import { useNeedsYouQueue } from "./useNeedsYouQueue";
import {
  currentActionItemsVisit,
  useActionColumnScopes,
  useActionColumnsRevision,
  projectActionables,
  SubjectDiscussionProvider,
  useHeldControlPressGuard,
  type PersistedActionItem,
  type ProjectDetail,
} from "@/ui/extensions/host";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import {
  buildProjectsHomeNeeds,
  buildRequestNeeds,
  canUndoDecision,
  readNeedReceipts,
  subscribeNeedReceipts,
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
  const queue = useNeedsYouQueue();
  const asked = useMemo(() => buildRequestNeeds(queue, [{ id: projectId, name: name ?? "", icon: null, color: null }])
    .filter((row) => row.project.id === projectId), [name, projectId, queue]);
  const board = useMemo(() => {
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
  const rows = [...board, ...asked];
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

const PREVIEW_SIZE = 5;

export function OverviewNeeds({ needs, full = false, phone = false, onSeeAll }: {
  needs: OverviewNeedsView; full?: boolean; phone?: boolean; onSeeAll?(): void;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const pressGuard = useHeldControlPressGuard();
  const limit = phone ? 3 : PREVIEW_SIZE;
  const canExpand = !full && needs.count > limit;
  const preview = canExpand && !showAll;
  // Agents that have stopped come first, the longest waiting on top. Receipts are
  // not open asks: always retain Undo, even for actions below the fold.
  const requests = [...needs.requests].sort((a, b) => a.openedAtMs - b.openedAtMs).slice(0, preview ? limit : undefined);
  const receipts = new Map(needs.receipts.map(receipt => [receipt.row.key, receipt]));
  let remaining = limit - requests.length;
  const rows = preview
    ? needs.rows.filter(row => receipts.has(row.key) || remaining-- > 0)
    : needs.rows;
  // A single entry says everything at once. Several are lines, and one of them is open.
  const alone = needs.rows.length + needs.requests.length === 1;
  // The phone opens the first one, as its page for today does.
  const [first] = [...requests.map(({ key }) => "request/" + key), ...rows.map(({ key }) => key)];
  const shown = expanded ?? (phone ? first : null);
  const fold = (key: string) => ({
    open: alone || shown === key,
    ...(!alone && { toggle: () => setExpanded(shown === key ? phone ? "" : null : key) }),
  });
  return (
    <SubjectDiscussionProvider><PanelSurface variant="flush" className="project-need-panel pov-needs" role="region" aria-label="Needs you">
      {!phone && <ProjectNeedHeading variant="widget" count={needs.count} partial={needs.unknown}
        leading={<MessageSquareWarning aria-hidden="true"/>}
        action={onSeeAll && <Button variant="ghost" size="sm" aria-label="See all needs" onClick={onSeeAll}>See all</Button>}/>}
      {rows.length || requests.length ? (
        <NeedDiscussions rows={rows}><NeedCards keys={[...requests, ...rows].map(({ key }) => key)} answered={[...receipts.keys()]} open={alone ? null : expanded}>
          {requests.map(request => <li key={request.key}>
            <AgentRequestCard request={request} inProject now={needs.now} pressGuard={pressGuard} {...fold("request/" + request.key)} />
          </li>)}
          {rows.map((row) => <li key={row.key}>
            <NeedsYouCard row={row} inProject now={needs.now} receipt={receipts.get(row.key)} decisions={needs.decisions}
              label={[row.ref, row.title].filter(Boolean).join(" ")} {...fold(row.key)} />
          </li>)}
        </NeedCards></NeedDiscussions>
      ) : (
        <ProjectNeedEmpty clear={!needs.unknown}>
          {needs.unknown
            ? "Project activity is unavailable"
            : needs.name
              ? "Nothing needs you in " + needs.name
              : "Nothing needs you"}
        </ProjectNeedEmpty>
      )}
      {canExpand && <Button variant="ghost" size="xs" aria-expanded={showAll}
        onClick={() => setShowAll(!showAll)}>
        {showAll ? "Show fewer" : "Show all " + needs.count}
      </Button>}
    </PanelSurface></SubjectDiscussionProvider>
  );
}
