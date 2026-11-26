import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, CornerUpLeft, Diamond, Download, MessageSquareWarning, MessageSquare, Ticket } from "lucide-react";
import { Identicon } from "@/ui/design/primitives/display";
import {
  currentActionItemsVisit,
  formatWaited,
  useActionColumnScopes,
  useActionColumnsRevision,
  projectActionables,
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
import "./OverviewNeeds.css";

type Input = {
  projectId: string;
  detail: ProjectDetail | null;
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  decisions: ProjectOpenDecisions;
  discussionThreads?: readonly ProjectTaskCommentThread[] | null;
};
const glyphs = { ticket: Ticket, decision: Diamond, discussion: MessageSquare, install: Download };

/** The section and header consume the same project-scoped rows, including active Undo receipts. */
export function useOverviewNeeds({
  projectId,
  detail,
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
    count: shown.size - receipts.length,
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
  const trigger = useRef<HTMLButtonElement>(null);
  const controls = useId();
  if (receipt)
    return (
      <li className="pov-need-receipt">
        <Check aria-hidden="true" />
        <span role="status">
          {row.ref || row.title} · {receipt.label}
        </span>
        {receipt.undo && (
          <button type="button" onClick={() => void receipt.undo?.(decisions)}>
            <CornerUpLeft aria-hidden="true" />
            Undo
          </button>
        )}
      </li>
    );
  const Kind = glyphs[row.body.kind];
  return (
    <li
      className="pov-need-item"
      data-open={open}
      onKeyDown={(event) => {
        if (!event.defaultPrevented && event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          toggle();
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        className="pov-need-row"
        aria-expanded={open}
        aria-controls={open ? controls : undefined}
        aria-label={[row.ref, row.title].filter(Boolean).join(" ")}
        title={row.why}
        onClick={toggle}
      >
        <Kind aria-hidden="true" />
        <span className="pov-need-ref">{row.ref}</span>
        <span className="pov-need-title">{row.title}</span>
        <span title={row.askedBy ?? undefined} className="pov-need-who">
          {row.askedBy && <Identicon seed={row.askedBy} />}
        </span>
        <time dateTime={new Date(row.since).toISOString()}>{formatWaited(Math.max(0, now - row.since))}</time>
      </button>
      {open && (
        <div className="pov-need-detail" id={controls}>
          <ProjectNeedActions row={row} />
        </div>
      )}
    </li>
  );
}

export function OverviewNeeds({ needs }: { needs: OverviewNeedsView }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const committed = !!expanded && needs.receipts.some((receipt) => receipt.row.key === expanded);
  useEffect(() => {
    if (committed) setExpanded(null);
  }, [committed]);
  return (
    <section className="pov-needs" aria-label="Needs you">
      <h2>
        <MessageSquareWarning aria-hidden="true" />
        Needs you
        <span data-hot={needs.count > 0} title={needs.unknown ? "Some sources are unavailable" : undefined}>
          {needs.count}
          {needs.unknown && "+"}
        </span>
      </h2>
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
      ) : (
        <p className="pov-need-empty">
          {!needs.unknown && <Check aria-hidden="true" />}
          {needs.unknown
            ? "Project activity is unavailable"
            : needs.name
              ? "Nothing needs you in " + needs.name
              : "Nothing needs you"}
        </p>
      )}
    </section>
  );
}
