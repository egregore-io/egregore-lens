import { useThemeScopeProps } from "@/ui/design/ThemeScope";
// The right-panel tab a decision's comment opens (C40 decision host, C43 S4):
// the decision named by its `D-<n>` alias, read fresh from the store, with
// its comment threads, the requested one expanded and a live composer.
// Sending goes through the decision's own project's delivery.
import { useEffect, useMemo, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ActionDecision } from "@/runtime/types/projects";
import {
  CommentThreads,
  ProjectThemeScope,
  upsertDecisionEntity,
  useBoardDecisionEntity,
  useProjectCommentDelivery,
  type BoardEntityDoor,
  type CommentSubjectInput,
  type ExtensionSurfaceRenderProps,
} from "@/ui/extensions/host";
import { CopyAlias } from "./ActionBoardShared";
import "./action-board.css";
import "./action-board-mobile.css";
import "./ticketPage.css";

const DECISION_REF = /^D-[1-9]\d*$/;
const THREAD_REF = /^TH-[1-9]\d*$/;

/** A decision tab's address: the decision, and the comment thread it opened at. */
export function decisionDiscussionRefs(
  params: Readonly<Record<string, unknown>> | undefined,
): { decisionRef: string; threadRef?: string } | null {
  const decisionRef = params?.decisionRef;
  const threadRef = params?.threadRef;
  if (typeof decisionRef !== "string" || !DECISION_REF.test(decisionRef)) return null;
  if (threadRef === undefined || threadRef === null || threadRef === "") return { decisionRef };
  if (typeof threadRef !== "string" || !THREAD_REF.test(threadRef)) return null;
  return { decisionRef, threadRef };
}

export function ActionBoardDecisionSurface({ contract }: ExtensionSurfaceRenderProps) {
  const refs = decisionDiscussionRefs(contract.params);
  if (!refs) return <p role="alert">Decision discussion unavailable.</p>;
  return (
    <BoundDecisionDiscussion
      key={refs.decisionRef}
      {...refs}
      contract={contract}
    />
  );
}

/** The decision as read for this alias from the unified entity store: undefined while reading, null when it cannot be had. */
function useDecisionByRef(decisionRef: string): ActionDecision | null | undefined {
  const runtime = useLensRuntimeOptional();
  const door = useMemo<BoardEntityDoor | null>(() => {
    if (!runtime) return null;
    const ai = runtime.actionItems;
    const lookupRef = runtime.projects?.lookupRef;
    if (!ai && !lookupRef) return null;
    return {
      getDecision: ai?.getDecision,
      getDecisionsBatch: ai?.getDecisionsBatch,
      lookupRef,
    };
  }, [runtime]);
  const { decision: liveDecision, missing } = useBoardDecisionEntity(decisionRef, door);
  const [read, setRead] = useState<{ runtime: typeof runtime; ref: string; settled: boolean }>();
  useEffect(() => {
    if (liveDecision || missing) return;
    let active = true;
    const lookup = runtime?.projects?.lookupRef;
    const settle = (decision: ActionDecision | null) => {
      if (!active) return;
      if (decision) upsertDecisionEntity(decision);
      setRead({ runtime, ref: decisionRef, settled: true });
    };
    if (door?.getDecisionsBatch) {
      // useBoardDecisionEntity already triggered ensureDecision via getDecisionsBatch.
      return () => { active = false; };
    }
    if (typeof lookup !== "function") {
      settle(null);
    } else {
      Promise.resolve()
        .then(() => lookup(decisionRef))
        .then(
          (result) => settle(
            result?.kind === "decision" && result.decision?.ref === decisionRef ? result.decision : null,
          ),
          () => settle(null),
        );
    }
    return () => {
      active = false;
    };
  }, [runtime, decisionRef, door, liveDecision, missing]);
  if (liveDecision) return liveDecision;
  if (missing) return null;
  return read?.runtime === runtime && read.ref === decisionRef && read.settled ? null : undefined;
}

function BoundDecisionDiscussion({ decisionRef, threadRef, contract }: {
  decisionRef: string;
  threadRef?: string;
  contract: ExtensionSurfaceRenderProps["contract"];
}) {
  const decision = useDecisionByRef(decisionRef);
  const projectId = decision?.project_id ?? null;
  // The decision's own project: its linked agents, as a task's discussion has.
  const delivery = useProjectCommentDelivery({ projectId, decisionAsker: decision?.asker });
  const subject = useMemo<CommentSubjectInput | null>(
    () => decision
      ? { kind: "decision", decisionId: decision.id, alias: decision.ref, title: decision.title, projectId }
      : null,
    [decision, projectId],
  );
  const title = decision ? `${decision.ref} · ${decision.title}` : null;
  const { updateParams } = contract.actions;
  useEffect(() => {
    if (title && title !== contract.title) updateParams({}, { title });
  }, [title, contract.title, updateParams]);

  if (decision === undefined) return <p role="status" data-lens-opening-pending="">Loading decision</p>;
  if (!decision || !subject) return <p role="status">{`Decision ${decisionRef} is unavailable.`}</p>;
  return (
    <ProjectThemeScope projectId={projectId}>
      <DecisionSection label={`Decision ${decision.ref}`}>
        <div className="lens-board-detail-header-row u-row">
          <CopyAlias alias={decision.ref} what="decision" className="lens-board-detail-alias" />
          <h2 className="lens-board-detail-title u-min-w-0 u-flex-1">{decision.title}</h2>
        </div>
        <CommentThreads
          subject={subject}
          presentation="discussion"
          label={`Comments on ${decision.ref}`}
          delivery={delivery}
          initialThreadRef={threadRef}
          threadOpenRequest={typeof contract.params.threadOpenRequest === "string" ? contract.params.threadOpenRequest : undefined}
        />
      </DecisionSection>
    </ProjectThemeScope>
  );
}

function DecisionSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section {...useThemeScopeProps()} className="u-stack u-gap-3 u-p-3 u-min-h-0" aria-label={label}>
      {children}
    </section>
  );
}
