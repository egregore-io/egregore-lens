import { SubjectDiscussionProvider } from "@/ui/extensions/host";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MessageSquareWarning } from "lucide-react";
import { PanelSurface } from "@/ui/design/patterns";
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

export function OverviewNeeds({ needs }: { needs: OverviewNeedsView }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const requestPrefix = "request/";
  const committed = !!expanded && needs.receipts.some((receipt) => receipt.row.key === expanded);
  useEffect(() => {
    if (committed) setExpanded(null);
  }, [committed]);
  return (
    <SubjectDiscussionProvider><PanelSurface variant="flush" className="project-need-panel pov-needs" role="region" aria-label="Needs you">
      <ProjectNeedHeading variant="widget" count={needs.count} partial={needs.unknown} leading={<MessageSquareWarning aria-hidden="true"/>}/>
      <WaitingAgentGroup
        requests={needs.requests}
        openKey={expanded?.startsWith(requestPrefix) ? expanded.slice(requestPrefix.length) : null}
        onOpenChange={(key) => setExpanded(key ? requestPrefix + key : null)}
      />
      {!!needs.rows.length && <NeedsYouGroupHeading kind="decisions" count={needs.count - needs.requests.length} />}
      {needs.rows.length ? (
        <ul>
          {needs.rows.map((row) => (
            <NeedRow
              key={row.key}
              row={row}
              open={expanded === row.key}
              decisions={needs.decisions}
              receipt={needs.receipts.find((r) => r.row.key === row.key)}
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
    </PanelSurface></SubjectDiscussionProvider>
  );
}
