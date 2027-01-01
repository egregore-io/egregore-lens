import { PhoneArt } from "@/ui/design/DecoDrawing";
import { PhoneSign } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { TrackMotion } from "./TrackMotion";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { ColumnMotion } from "@/ui/design/motion/ColumnMotion";
import { PageComing } from "@/ui/design/patterns/layout";
import { ArrowLeft, Check, ChevronRight, GitBranch, MessageSquare, Plus } from "lucide-react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useShownHere } from "@/ui/workbench/frame/shownHere";
import { openTicketAnywhere } from "@/plugin/ticketOpenDoor";
import { isOpaqueAgentId, isOpaqueSessionId } from "@/lib/humanLabels";
import { openReferenceOverlay } from "@/ui/features/references/chips/referenceOverlay";
import { openWrittenTarget } from "@/ui/features/references/chips/openWrittenTarget";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { useSideInRail, WindowList, WindowSide } from "@/ui/workbench/wholeScreen";
import {
  useChangeDetailTarget,
  type ChangeAnswerNeedsYouResult,
  type ChangeBuild,
  type ChangeDetail,
  type ChangeDocumentAdditionKind,
  type ChangeNeedsYouDecision,
  type ChangeProof,
  type ChangesStore,
  type ChangeSummary,
  type ChangeTicket,
  type ChangeVerdictTicketEffects,
  type FileDiff,
  type ReviewChecklistAnswer,
} from "./changesStore";
import {
  formatChangeTime,
  formatChangeWhen,
  formatTicketStatus,
  HistoryFlowSvg,
  MakerFace,
  MakerFaces,
  makerNames,
  ProofSummary,
  ticketTone,
} from "./changesParts";
import { type PlacedCodeThread } from "./changeCodeAnchors";
import { changeSubject } from "./changeSubject";
import { useChangeCodeComments } from "./useChangeCodeComments";
import { ChangeCommentsPanel, type ChangeCommentFocus } from "./ChangeCommentsPanel";
import { MergeApprovalLine } from "./ChangesMergeView";
import {
  orderedFilesByDir,
  requestDiffFile,
  useActiveDiffViewer,
  useViewedFiles,
} from "./changeDiffBridge";
import { AssignMenu, assignableAgents, type AssignableAgent } from "./AssignMenu";
import { ChangeComing, useKnownChange } from "./ChangeComing";
import { ChangeFilesTree } from "./ChangeFilesTree";
import { ChangeDiffView } from "./ChangeDiffView";

export type ChangeDiffOpenRequest = Readonly<{
  projectId: string;
  repoId: string;
  oid: string | null;
  branch: string | null;
  filePath: string;
  changeKey: string;
  title: string;
}>;

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif|avif|apng);base64,/i;

type LocalImageBridge = {
  readWorkspaceImageDataUrl?: (filePath: string) => Promise<string>;
  readToolImageThumbnail?: (filePath: string) => Promise<string>;
  convertFileSrc?: (filePath: string) => string;
};

function fallbackLocalImageUrl(filePath: string, bridge?: LocalImageBridge): string {
  const converted = bridge?.convertFileSrc?.(filePath);
  if (converted) return converted;
  if (filePath.startsWith("file://") || filePath.startsWith("http://") || filePath.startsWith("https://")) {
    return filePath;
  }
  return filePath.startsWith("/") ? `file://${encodeURI(filePath)}` : filePath;
}

function useLocalImageSrc(rawPath: string) {
  const [src, setSrc] = useState<string | null>(() =>
    SAFE_DATA_IMAGE_RE.test(rawPath) ? rawPath : null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (SAFE_DATA_IMAGE_RE.test(rawPath)) {
      setSrc(rawPath);
      return;
    }
    let alive = true;
    const bridge = (
      typeof window !== "undefined"
        ? (window as unknown as { lensElectron?: LocalImageBridge }).lensElectron
        : undefined
    );
    const readers: Array<() => Promise<string>> = [];
    if (bridge?.readWorkspaceImageDataUrl) {
      readers.push(() => bridge.readWorkspaceImageDataUrl!(rawPath));
    }
    if (bridge?.readToolImageThumbnail) {
      readers.push(() => bridge.readToolImageThumbnail!(rawPath));
    }
    if (readers.length === 0) {
      setSrc(fallbackLocalImageUrl(rawPath, bridge));
      return;
    }
    setSrc(null);
    void (async () => {
      for (const read of readers) {
        try {
          const dataUrl = await read();
          if (!alive) return;
          if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/")) {
            setSrc(dataUrl);
            return;
          }
        } catch {
          // Try the next reader.
        }
      }
      if (!alive) return;
      const converted = bridge?.convertFileSrc?.(rawPath);
      if (converted) {
        setSrc(converted);
      } else {
        setFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [rawPath]);

  return { src, failed, onError: () => setFailed(true) };
}

function ProofPicture({
  path,
  label,
  tall,
  onZoom,
}: {
  path: string;
  label: string;
  tall?: boolean;
  onZoom: (pic: { src: string; label: string }) => void;
}) {
  const { src, failed, onError } = useLocalImageSrc(path);
  if (failed) {
    return (
      <p className="chg-sm">
        Picture unavailable: {label}
      </p>
    );
  }
  if (!src) {
    return (
      <p className="chg-sm" role="status">
        Loading picture…
      </p>
    );
  }
  return (
    <button
      type="button"
      className={`chg-shot${tall ? " is-tall" : ""}`}
      aria-label={`Open picture: ${label}`}
      onClick={() => onZoom({ src, label })}
    >
      <img src={src} alt={label} onError={onError} />
    </button>
  );
}

function formatClosedTicketsSummary(effects: ChangeVerdictTicketEffects): string | null {
  const closed = effects.closed ?? [];
  if (!closed.length) return null;
  const core = closed.find((entry) => !entry.isChild);
  const childCount = closed.filter((entry) => entry.isChild).length;
  if (core) {
    if (childCount <= 0) return `Closed ${core.ref}`;
    const noun = childCount === 1 ? "child ticket" : "child tickets";
    return `Closed ${core.ref} and ${childCount} ${noun}`;
  }
  const noun = childCount === 1 ? "child ticket" : "child tickets";
  return `Closed ${childCount} ${noun}`;
}

function VerdictTicketEffectsLines({ effects }: { effects: ChangeVerdictTicketEffects }) {
  const closedLine =
    effects.action === "pass" || effects.action === "merge"
      ? formatClosedTicketsSummary(effects)
      : null;
  const movedLine =
    effects.action === "stop" && (effects.reopened?.length ?? 0) > 0
      ? `Moved ${effects.reopened!.map((r) => r.ref).join(", ")} back to In progress`
      : null;
  const keptOpen = effects.keptOpen ?? [];
  const skipped = effects.skipped ?? [];
  const refused = effects.refused ?? [];
  const showNote =
    Boolean(effects.note) && !closedLine && keptOpen.length === 0 && refused.length === 0;
  if (!closedLine && !movedLine && keptOpen.length === 0 && skipped.length === 0 && refused.length === 0 && !showNote) {
    return null;
  }
  return (
    <>
      {closedLine ? <p className="chg-sm">{closedLine}</p> : null}
      {movedLine ? <p className="chg-sm">{movedLine}</p> : null}
      {keptOpen.map((item) => (
        <p key={`kept-${item.ref}`} className="chg-sm">
          {item.message}
        </p>
      ))}
      {skipped.map((item) => (
        <p key={`skip-${item.ref}`} className="chg-sm">
          {item.reason}
        </p>
      ))}
      {refused.map((item) => (
        <p key={`refused-${item.ref}`} className="chg-sm chg-bad" role="alert">
          {item.message ||
            (effects.action === "pass"
              ? `${item.ref} was not closed. The board refused it.`
              : effects.action === "stop"
                ? `${item.ref} was not moved. The board refused it.`
                : `${item.ref} was not reopened. The board refused it.`)}
        </p>
      ))}
      {showNote ? <p className="chg-sm">{effects.note}</p> : null}
    </>
  );
}

function releaseWords({ state, newer }: NonNullable<ChangeDetail["release"]>): string {
  if (state === "all") return "Released: it runs in this Lens.";
  if (state === "none") return "Not released yet.";
  return `Released, except ${newer === 1 ? "one newer commit" : `${newer} newer commits`}.`;
}

function outdatedWords({ newerThanWords = 0, writtenByName }: ChangeDetail): string {
  const came = newerThanWords === 1 ? "one commit has come" : `${newerThanWords} commits have come`;
  return `The code has changed since ${displayAgentName(writtenByName)} explained it: ${came} in. Parts of this may no longer be true.`;
}

function displayAgentName(name: string | null | undefined, fallback = "An agent"): string {
  const clean = (name ?? "").trim();
  if (!clean || isOpaqueAgentId(clean) || isOpaqueSessionId(clean)) return fallback;
  return clean;
}

function formatBuildDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 90) return `${seconds} s`;
  return `${Math.round(seconds / 60)} min`;
}

function ProofSection({
  proofs,
  builds,
  seedByName,
  onZoomPicture,
}: {
  proofs: readonly ChangeProof[];
  builds: readonly ChangeBuild[];
  seedByName: ReadonlyMap<string, string>;
  onZoomPicture: (pic: { src: string; label: string }) => void;
}) {
  if (!proofs.length && !builds.length) {
    return (
      <section className="chg-section">
        <h2>Tests</h2>
        <p className="chg-sm">Nothing attached yet.</p>
      </section>
    );
  }
  const testFlips = proofs.filter((p) => p.kind === "test_flip");
  const metrics = proofs.filter((p) => p.kind === "metric");
  const runs = proofs.filter((p) => p.kind === "run");
  const pictures = proofs.filter((p) => p.kind === "picture" && p.path);
  const byNames = [
    ...new Set(
      proofs
        .map((p) => (p.byName || p.by ? displayAgentName(p.byName || p.by) : ""))
        .filter(Boolean),
    ),
  ];
  const orderedBuilds = [...builds].sort((a, b) => a.startedAt - b.startedAt);
  const passedBuilds = builds.filter((b) => b.state === "passed").length;

  return (
    <section className="chg-section">
      <h2>Tests</h2>
      {builds.length > 0 ? (
        <div className="chg-builds" aria-label="Build tool runs">
          <div className="chg-run chg-run-builds">
            <span>
              {builds.length === 1 ? "Build run" : `${builds.length} build runs`}
            </span>
            <i aria-hidden="true">
              {orderedBuilds.slice(-20).map((b) => (
                <u
                  key={b.id}
                  className={
                    b.state === "passed"
                      ? "is-pass"
                      : b.state === "failed"
                        ? "is-fail"
                        : b.state === "running"
                          ? "is-live"
                          : "is-skip"
                  }
                />
              ))}
            </i>
            <small>
              {passedBuilds} of {builds.length}
            </small>
          </div>
          {builds.map((item) => {
            const dur = formatBuildDuration(item.durationS);
            const stateWord =
              item.state === "passed"
                ? dur
                  ? `passed in ${dur}`
                  : "passed"
                : item.state === "failed"
                  ? dur
                    ? `failed after ${dur}`
                    : "failed"
                  : item.state === "running"
                    ? "running"
                    : "did not run";
            return (
              <div key={item.id} className="chg-build-row">
                <i
                  className={`chg-build-dot is-${item.state}`}
                  aria-hidden="true"
                />
                <span className="chg-build-label">
                  <b>{item.label}</b>
                  {item.byName ? <small>by {displayAgentName(item.byName)}</small> : null}
                </span>
                <em className={`chg-build-state is-${item.state}`}>{stateWord}</em>
                {item.logPath ? (
                  <button
                    type="button"
                    className="chg-btn chg-btn-sm chg-build-log"
                    onClick={(event) => openWrittenTarget(item.logPath!, event.currentTarget)}
                  >
                    Log
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {testFlips.length > 0 ? (
        <>
          <div className="chg-pf chg-pf-head">
            <span />
            <small>Before</small>
            <small>Now</small>
          </div>
          {testFlips.map((item) => (
            <div key={item.id} className="chg-pf">
              <span>{item.label}</span>
              <small className="is-no">{item.before || "failed"}</small>
              <small className="is-yes">{item.now || "passes"}</small>
            </div>
          ))}
        </>
      ) : null}

      {metrics.length > 0 ? (
        <>
          <div className="chg-pf chg-pf-wide chg-pf-head">
            <span />
            <small>Before</small>
            <small>Now</small>
          </div>
          {metrics.map((item) => (
            <div key={item.id} className="chg-pf chg-pf-wide">
              <span>{item.label}</span>
              <small>{item.before || "—"}</small>
              <small className="is-yes">{item.now || "—"}</small>
            </div>
          ))}
        </>
      ) : null}

      {runs.map((item) => {
        const total = Math.max(1, item.total ?? 1);
        const passed = Math.max(0, Math.min(total, item.passed ?? 0));
        return (
          <div key={item.id} className="chg-run">
            <span>{item.label}</span>
            <i aria-hidden="true">
              {Array.from({ length: Math.min(total, 20) }, (_, idx) => (
                <u key={idx} className={idx < passed ? "is-pass" : "is-fail"} />
              ))}
            </i>
            <small>
              {passed} of {total}
            </small>
          </div>
        );
      })}

      {pictures.map((item) => (
        <ProofPicture
          key={item.id}
          path={item.path!}
          label={item.label}
          tall={item.tall}
          onZoom={onZoomPicture}
        />
      ))}

      {byNames.length > 0 ? (
        <div className="chg-meta chg-meta-by">
          <MakerFace name={byNames[0]} seed={seedByName.get(byNames[0])} small />
          <span>
            Attached by <b>{makerNames(byNames)}</b>
          </span>
        </div>
      ) : null}
    </section>
  );
}

type Assigning = Readonly<{
  agents: readonly AssignableAgent[];
  to(role: "builder" | "reviewer", agentId: string | null): Promise<string | null>;
}>;

/** One name in the head of a change; where it can be changed, a key. */
function PersonOfChange({ role, name, now, chosen = false, without, assign, children }: {
  role: "builder" | "reviewer"; name: string; now: readonly string[]; chosen?: boolean; without?: string; assign: Assigning | null; children: ReactNode;
}) {
  if (!assign) return <span className="chg-person">{children}</span>;
  return (
    <AssignMenu role={role} name={name} now={now} chosen={chosen} without={without} agents={assign.agents} onAssign={(id) => assign.to(role, id)}>
      {children}
    </AssignMenu>
  );
}

/** Files listed on the page before the rest folds away: those with the most changed lines. */
const FILES_SHOWN = 4;

/** What reviewers said before their newest word, newest first, behind one line. */
function EarlierReviews({ verdicts, seedByName, onOpenComments }: {
  onOpenComments?: () => void;
  verdicts: ChangeDetail["verdicts"];
  seedByName: ReadonlyMap<string, string>;
}) {
  const past = verdicts
    .flatMap((v) => (v.earlier ?? []).map((said) => ({ ...said, actorId: v.actorId, name: displayAgentName(v.actorName) })))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (!past.length) return null;
  return (
    <details className="chg-earlier">
      <summary>
        <ChevronRight aria-hidden="true" />
        {past.length === 1 ? "1 earlier review" : `${past.length} earlier reviews`}
      </summary>
      {past.map((said) => (
        <div key={`${said.actorId}-${said.updatedAt}`} className="chg-rev">
          <MakerFace name={said.name} seed={seedByName.get(said.name)} />
          <span className="chg-rev-body">
            <b>{said.name}</b>{" "}
            {said.verdict === "stop" ? <span className="chg-bad">stopped it</span> : "passed it"}{" "}
            <span className="chg-sm">{formatChangeWhen(said.updatedAt)}</span>
            {said.reason ? <p>{said.reason}</p> : null}
            {said.commentId && onOpenComments ? (
              <p><button type="button" className="chg-said-in" onClick={onOpenComments}>See the comment</button></p>
            ) : null}
          </span>
        </div>
      ))}
    </details>
  );
}

function ExplainedPane({
  detail,
  refreshing = false,
  refreshError = null,
  filesError = null,
  loadingMoreFiles = false,
  activeDiffPath,
  viewedPaths,
  onSelectFile,
  onRetryFiles,
  onLoadMoreFiles,
  onOpenChild,
  onOpenTicket,
  onLinkTicket,
  assign,
  onZoomPicture,
  commentCount = 0,
  onOpenComments,
  onVerdict,
  onAddDocumentNote,
  onApproveArchitecture,
  onResolve,
  onGateEvent,
  onAnswerNeedsYou,
  onAnswerDecision,
}: {
  onOpenComments?: () => void;
  detail: ChangeDetail;
  refreshing?: boolean;
  refreshError?: string | null;
  filesError?: string | null;
  loadingMoreFiles?: boolean;
  activeDiffPath: string | null;
  viewedPaths: ReadonlySet<string>;
  onSelectFile: (path: string) => void;
  onRetryFiles?: () => void;
  onLoadMoreFiles?: () => void;
  onOpenChild: (child: ChangeSummary) => void;
  onOpenTicket?: (ticket: ChangeTicket, from: Element | null) => void;
  onLinkTicket: (ticketRef: string) => Promise<void>;
  /** Absent where nobody can be chosen: a change of the past. */
  assign: Assigning | null;
  onZoomPicture: (pic: { src: string; label: string }) => void;
  commentCount?: number;
  onVerdict?: (
    verdict: "pass" | "stop" | "withdraw",
    checklist?: readonly ReviewChecklistAnswer[],
    extras?: { ruleRef?: string | null; suggestedRule?: string | null },
  ) => Promise<void>;
  onAddDocumentNote?: (input: {
    text: string;
    kind: ChangeDocumentAdditionKind;
    expectedPlanRevision: number | null;
  }) => Promise<void>;
  onApproveArchitecture?: (input: {
    decision: "approved" | "rejected" | "clear";
    note?: string | null;
  }) => Promise<void>;
  onResolve?: (input: {
    resolution: "merged" | "not_needed" | "clear";
    via?: string | null;
    reason?: string | null;
  }) => Promise<void>;
  onGateEvent?: (gateId: string, undo: boolean) => Promise<void>;
  onAnswerNeedsYou?: (
    needsYouId: string,
    outcome: "good" | "wrong",
    message?: string,
    retryNotifyOnly?: boolean,
  ) => Promise<ChangeAnswerNeedsYouResult>;
  onAnswerDecision?: (
    decision: ChangeNeedsYouDecision,
    optionKey: string,
    retryNotifyOnly?: boolean,
  ) => Promise<ChangeAnswerNeedsYouResult>;
}) {
  const phone = usePhoneLayout();
  const [linking, setLinking] = useState(false);
  const [ticketInput, setTicketInput] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [hoveredChild, setHoveredChild] = useState<string | null>(null);
  const [verdictBusy, setVerdictBusy] = useState(false);
  const [verdictError, setVerdictError] = useState<string | null>(null);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [stageBusy, setStageBusy] = useState(false);
  const [stageError, setStageError] = useState<string | null>(null);
  const [resolveMode, setResolveMode] = useState<"merged" | "not_needed" | null>(null);
  const [resolveVia, setResolveVia] = useState("");
  const [resolveReason, setResolveReason] = useState("");
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [reviewingSelf, setReviewingSelf] = useState(false);
  const [wrongForId, setWrongForId] = useState<string | null>(null);
  const [wrongText, setWrongText] = useState("");
  const [answerBusyId, setAnswerBusyId] = useState<string | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [notifyTrouble, setNotifyTrouble] = useState<{
    detail: string;
    retry: () => Promise<ChangeAnswerNeedsYouResult>;
  } | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [codeSort, setCodeSort] = useState<"file" | "order">("file");
  const [archBusy, setArchBusy] = useState(false);
  const [archError, setArchError] = useState<string | null>(null);
  const [archRejecting, setArchRejecting] = useState(false);
  const [archRejectNote, setArchRejectNote] = useState("");
  const [checklistDraft, setChecklistDraft] = useState<
    Record<string, { answer: "yes" | "no" | "not_checked"; detail: string }>
  >({});
  const [stopRuleRef, setStopRuleRef] = useState("");
  const [stopSuggestedRule, setStopSuggestedRule] = useState("");
  const [docNoteOpen, setDocNoteOpen] = useState(false);
  const [docNoteOpenedRevision, setDocNoteOpenedRevision] = useState<number | null>(null);
  const [docNoteKind, setDocNoteKind] = useState<ChangeDocumentAdditionKind>("note");
  const [docNoteText, setDocNoteText] = useState("");
  const [docNoteBusy, setDocNoteBusy] = useState(false);
  const [docNoteError, setDocNoteError] = useState<string | null>(null);

  useEffect(() => {
    setReviewingSelf(false);
    setSelectedStageId(null);
    setStageBusy(false);
    setStageError(null);
    setResolveMode(null);
    setResolveVia("");
    setResolveReason("");
    setResolveBusy(false);
    setResolveError(null);
    setWrongForId(null);
    setWrongText("");
    setAnswerError(null);
    setNotifyTrouble(null);
    setRetryBusy(false);
    setArchBusy(false);
    setArchError(null);
    setArchRejecting(false);
    setArchRejectNote("");
    setChecklistDraft({});
    setStopRuleRef("");
    setStopSuggestedRule("");
    setDocNoteOpen(false);
    setDocNoteOpenedRevision(null);
    setDocNoteKind("note");
    setDocNoteText("");
    setDocNoteBusy(false);
    setDocNoteError(null);
  }, [detail.changeKey]);

  useEffect(() => {
    setChecklistDraft({});
    setStopRuleRef("");
    setStopSuggestedRule("");
    setVerdictError(null);
  }, [detail.changeKey, detail.planRevision, detail.headOid]);

  useEffect(() => {
    setArchRejecting(false);
    setArchRejectNote("");
    setArchError(null);
  }, [detail.changeKey, detail.planRevision]);

  const handleRetryNotify = async () => {
    if (!notifyTrouble) return;
    setRetryBusy(true);
    try {
      const res = await notifyTrouble.retry();
      if (res.agentNotified || !res.agentNotifyError) {
        setNotifyTrouble(null);
      } else {
        setNotifyTrouble({ detail: res.agentNotifyError, retry: notifyTrouble.retry });
      }
    } catch (err) {
      setNotifyTrouble({
        detail: err instanceof Error ? err.message : "The agent could not be reached.",
        retry: notifyTrouble.retry,
      });
    } finally {
      setRetryBusy(false);
    }
  };

  const seedByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of detail.agents) {
      if (agent.name && agent.avatarSeed && !map.has(agent.name)) {
        map.set(agent.name, agent.avatarSeed);
      }
    }
    if (detail.gate?.turn && detail.gate.turnAvatarSeed && !map.has(detail.gate.turn)) {
      map.set(detail.gate.turn, detail.gate.turnAvatarSeed);
    }
    if (detail.reviewerName && detail.reviewerAvatarSeed && !map.has(detail.reviewerName)) {
      map.set(detail.reviewerName, detail.reviewerAvatarSeed);
    }
    if (detail.plannedReviewerName && detail.plannedReviewerAvatarSeed && !map.has(detail.plannedReviewerName)) {
      map.set(detail.plannedReviewerName, detail.plannedReviewerAvatarSeed);
    }
    return map;
  }, [
    detail.agents,
    detail.gate,
    detail.reviewerName,
    detail.reviewerAvatarSeed,
    detail.plannedReviewerName,
    detail.plannedReviewerAvatarSeed,
  ]);

  const track = useRef<HTMLOListElement>(null);
  const hasKnownMaker = detail.makers.some((name) => name && name !== "?");

  const gateIndex = detail.gate
    ? detail.gates.findIndex((gate) => gate.id === detail.gate?.gateId)
    : -1;
  const activeVerdicts = detail.verdicts.filter((v) => v.verdict === "pass" || v.verdict === "stop");
  const writer = detail.writtenByName ? displayAgentName(detail.writtenByName) : null;
  // It came in and nothing holds it: nobody is asked for anything any more.
  const through = detail.merged && !detail.gate?.stopped && detail.gates.some((gate) => gate.id === detail.gate?.gateId && gate.kind === "done");
  const lastVerdict = activeVerdicts.find((v) => !v.fromBefore) ?? null;
  const planned = !through && !detail.reviewerName && !detail.reviewerId ? detail.plannedReviewerName : null;
  const reviewer = detail.reviewerName ? displayAgentName(detail.reviewerName) : lastVerdict ? displayAgentName(lastVerdict.actorName) : "";
  const reviewerId = detail.reviewerId ?? (detail.reviewerName ? null : lastVerdict?.actorId ?? null);
  const reviewerDone = Boolean(lastVerdict && (reviewerId ? lastVerdict.actorId === reviewerId : displayAgentName(lastVerdict.actorName) === reviewer));
  const isOperatorReviewing = reviewingSelf || detail.reviewerId === "operator";
  const filesLoaded = detail.filesLoaded !== false;
  const passPlanError = detail.passPlanError ?? null;
  const passPlanFailure = refreshError || filesError || passPlanError;
  const passPlanReady = filesLoaded && !refreshing && !passPlanFailure;
  const archApprovalCurrent =
    detail.architectureApproval?.decision === "approved" &&
    (detail.architectureApproval.planRevision == null ||
      detail.planRevision == null ||
      detail.architectureApproval.planRevision === detail.planRevision);
  const archApprovalPending = detail.changesArchitecture === true && !archApprovalCurrent;
  const reviewChecklistItems = detail.reviewChecklist ?? [];
  const checklistHasNegative = reviewChecklistItems.some(
    (item) => checklistDraft[item.id]?.answer === "no",
  );

  const collectChecklistAnswers = (
    verdict: "pass" | "stop",
  ): ReviewChecklistAnswer[] | null => {
    const out: ReviewChecklistAnswer[] = [];
    const missingTitles: string[] = [];
    const negativeTitles: string[] = [];
    for (const item of reviewChecklistItems) {
      const entry = checklistDraft[item.id];
      if (!entry) {
        if (verdict === "pass") missingTitles.push(item.title);
        continue;
      }
      const detailText = entry.detail.trim();
      if ((entry.answer === "no" || entry.answer === "not_checked") && !detailText) {
        setVerdictError(
          `Add ${entry.answer === "no" ? "place and reason" : "a reason"} for "${item.title}".`,
        );
        return null;
      }
      if (verdict === "pass" && entry.answer === "no") {
        negativeTitles.push(item.title);
      }
      out.push({
        id: item.id,
        title: item.title,
        answer: entry.answer,
        ...(detailText ? { detail: detailText } : {}),
      });
    }
    if (verdict === "pass" && missingTitles.length > 0) {
      setVerdictError(
        `Answer all review checklist points before passing (missing: ${missingTitles.join(", ")}).`,
      );
      return null;
    }
    if (verdict === "pass" && negativeTitles.length > 0) {
      setVerdictError(
        `Cannot pass with "No" on ${negativeTitles.join(", ")}; stop the change instead.`,
      );
      return null;
    }
    return out;
  };
  const hasFilesSnapshot = filesLoaded || detail.files.length > 0;
  const totalAdditions = detail.additions ?? 0;
  const totalDeletions = detail.deletions ?? 0;
  const implRows = [
    ["Easier", detail.implications.easier],
    ["Harder", detail.implications.harder],
    ["Can break", detail.implications.canBreak],
    ["The way back", detail.implications.wayBack],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));

  const orderedFiles = useMemo(() => orderedFilesByDir(detail.files), [detail.files]);
  const [allFilesOf, setAllFilesOf] = useState<string | null>(null);
  const filesFold = orderedFiles.length > FILES_SHOWN + 1;
  const allFiles = !filesFold || allFilesOf === detail.oid;
  const shownFiles = useMemo(() => {
    if (allFiles) return orderedFiles;
    const lines = (file: (typeof orderedFiles)[number]) => (file.additions ?? 0) + (file.deletions ?? 0);
    const most = new Set([...orderedFiles].sort((a, b) => lines(b) - lines(a)).slice(0, FILES_SHOWN));
    return orderedFiles.filter((file) => most.has(file));
  }, [allFiles, orderedFiles]);
  const hasSteps = detail.steps.length > 0;
  const effectiveCodeSort = hasSteps ? codeSort : "file";

  const submitLink = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = ticketInput.trim().toUpperCase();
    if (!/^T-[1-9]\d{0,15}$/.test(cleaned)) {
      setLinkError("Name a ticket like T-12");
      return;
    }
    setLinkError(null);
    try {
      await onLinkTicket(cleaned);
      setTicketInput("");
      setLinking(false);
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : "Could not link ticket.");
    }
  };

  const effectiveImportance = detail.importance ?? detail.tag ?? null;
  const importanceLabel =
    effectiveImportance === "critical"
      ? "Critical"
      : effectiveImportance === "normal"
        ? "Major"
        : effectiveImportance === "light"
          ? "Small"
          : null;
  const changeTags = detail.tags ?? [];
  const summaryText = detail.summary ?? detail.explanation;

  return (
    <section className="chg-pane" aria-label="Explained" data-phone-scroll="">
      {phone && <PhoneTitle title={detail.title} art={<PhoneArt name="task" />} signs={onOpenComments && <PhoneSign bare label={commentCount ? `Comments, ${commentCount}` : "Comments"} lit={!!commentCount} onClick={onOpenComments}><MessageSquare aria-hidden="true" /></PhoneSign>} />}
      <div className="chg-in">
        {phone ? null : <h1>{detail.title}</h1>}
        <div className="chg-meta chg-people">
          <PersonOfChange role="builder" name={hasKnownMaker ? makerNames(detail.makers) : ""} now={detail.agents.map(({ id }) => id)} chosen={detail.builderChosen} assign={through ? null : assign}>
            <MakerFaces makers={detail.makers} agents={detail.agents} max={6} small />
            {hasKnownMaker ? <span>Built by <b>{makerNames(detail.makers)}</b></span> : <span>{assign && !through ? "Assign a builder" : "Maker not known"}</span>}
          </PersonOfChange>
          {(through ? reviewerDone : planned || reviewer || assign) ? (
            <PersonOfChange role="reviewer" name={reviewer} now={reviewerId ? [reviewerId] : []} chosen={detail.reviewerChosen} without={detail.agents[0]?.id} assign={through ? null : assign}>
              <MakerFace name={planned || reviewer || "?"} seed={seedByName.get(planned || reviewer)} small />
              {planned ? <span><b>{planned}</b> will review it</span> : reviewer ? <span>{reviewerDone ? "Reviewed" : "Review"} by <b>{reviewer}</b></span> : <span>Assign a reviewer</span>}
            </PersonOfChange>
          ) : null}
          {writer && writer !== reviewer ? (
            <span className="chg-person">
              <MakerFace name={writer} seed={seedByName.get(writer)} small />
              <span>Explained by <b>{writer}</b></span>
            </span>
          ) : null}
          {detail.endedAt ? <span>{formatChangeWhen(detail.endedAt)}</span> : null}
        </div>

        <div className="chg-tags" aria-label="Importance and tags">
          {importanceLabel ? <span className={`chg-lv is-${effectiveImportance}`}>{importanceLabel}</span> : null}
          {changeTags.map((tag) => <span key={tag} className="chg-lv">{tag}</span>)}
          <span className="chg-where">
            {detail.branch && !detail.endedAt ? (
              <span className="chg-branch" title={detail.branch}><GitBranch aria-hidden="true" />{detail.branch}</span>
            ) : null}
            <span className="chg-oid">{detail.shortOid}</span>
          </span>
        </div>

        {detail.gate && detail.gates.length > 0 ? (() => {
          const gateEvents = detail.gateEvents ?? {};
          const selectedGate = selectedStageId
            ? detail.gates.find((g) => g.id === selectedStageId) ?? null
            : null;
          const selectedIdx = selectedGate
            ? detail.gates.findIndex((g) => g.id === selectedGate.id)
            : -1;
          const selectedManual = selectedGate ? gateEvents[selectedGate.id] : undefined;
          const hasLaterManualGate = (idx: number) =>
            idx >= 0 && detail.gates.slice(idx + 1).some((later) => Boolean(gateEvents[later.id]));
          const selectedCanMark = Boolean(
            onGateEvent
            && selectedGate
            && (selectedGate.kind === "tests" || selectedGate.kind === "install")
            && selectedIdx === gateIndex,
          );
          const selectedCanUndo = Boolean(
            onGateEvent
            && selectedGate
            && (selectedGate.kind === "tests" || selectedGate.kind === "install")
            && selectedManual
            && !detail.merged
            && !hasLaterManualGate(selectedIdx),
          );
          const manualEntries = detail.gates
            .filter((g) => (g.kind === "tests" || g.kind === "install") && Boolean(gateEvents[g.id]))
            .map((g) => ({ gate: g, event: gateEvents[g.id]! }));

          return (
            <div className="chg-track-wrap">
              <TrackMotion within={track} at={detail.gates[gateIndex]?.kind === "done" ? gateIndex + 1 : gateIndex} of={detail.changeKey} />
              <ol ref={track} className="chg-track" aria-label="Where it stands">
                {detail.gates.map((gate, idx) => {
                  const isDone = idx < gateIndex || (idx === gateIndex && gate.kind === "done");
                  const isNow = idx === gateIndex && gate.kind !== "done";
                  const isStopped = isNow && Boolean(detail.gate?.stopped);
                  const manualEvent = gateEvents[gate.id];
                  const supportsManual = gate.kind === "tests" || gate.kind === "install";
                  const canMark = Boolean(onGateEvent && supportsManual && isNow);
                  const canUndo = Boolean(
                    onGateEvent && supportsManual && manualEvent && !detail.merged && !hasLaterManualGate(idx),
                  );
                  const isInteractive = canMark || canUndo;
                  const isOpen = selectedStageId === gate.id && isInteractive;
                  return (
                    <li
                      key={gate.id}
                      className={`${isDone ? "is-ok" : isNow ? "is-now" : ""}${isStopped ? " is-stop" : ""}`}
                    >
                      <i aria-hidden="true">{isDone ? <Check /> : null}</i>
                      {isInteractive ? (
                        <button
                          type="button"
                          className="chg-track-btn"
                          aria-expanded={isOpen}
                          onClick={() => {
                            setStageError(null);
                            setSelectedStageId((prev) => (prev === gate.id ? null : gate.id));
                          }}
                        >
                          {gate.name}
                        </button>
                      ) : (
                        gate.name
                      )}
                    </li>
                  );
                })}
              </ol>
              {selectedGate && (selectedCanMark || selectedCanUndo) ? (
                <div className="chg-track-act" role="region" aria-label={`${selectedGate.name} stage action`}>
                  {selectedCanMark ? (
                    <>
                      <button
                        type="button"
                        className="chg-btn chg-btn-sm chg-btn-main"
                        disabled={stageBusy}
                        onClick={() => {
                          if (!onGateEvent) return;
                          setStageBusy(true);
                          setStageError(null);
                          void onGateEvent(selectedGate.id, false)
                            .then(() => setSelectedStageId(null))
                            .catch((err) =>
                              setStageError(err instanceof Error ? err.message : "Could not update stage."),
                            )
                            .finally(() => setStageBusy(false));
                        }}
                      >
                        {selectedGate.kind === "tests" ? "Mark as tested" : "Mark as merged"}
                      </button>
                      <button
                        type="button"
                        className="chg-btn chg-btn-sm"
                        disabled={stageBusy}
                        onClick={() => setSelectedStageId(null)}
                      >
                        Cancel
                      </button>
                    </>
                  ) : selectedCanUndo && selectedManual ? (
                    <>
                      <span className="chg-sm">
                        Marked as {selectedGate.kind === "tests" ? "tested" : "merged"} by{" "}
                        <b>{displayAgentName(selectedManual.byName, "You")}</b>{" "}
                        {formatChangeWhen(selectedManual.at)}
                      </span>
                      <button
                        type="button"
                        className="chg-btn chg-btn-sm"
                        disabled={stageBusy}
                        onClick={() => {
                          if (!onGateEvent) return;
                          setStageBusy(true);
                          setStageError(null);
                          void onGateEvent(selectedGate.id, true)
                            .then(() => setSelectedStageId(null))
                            .catch((err) =>
                              setStageError(err instanceof Error ? err.message : "Could not undo stage."),
                            )
                            .finally(() => setStageBusy(false));
                        }}
                      >
                        Take it back
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
              {manualEntries.map(({ gate, event }) =>
                selectedStageId === gate.id && selectedCanUndo ? null : (
                  <p key={`manual-${gate.id}`} className="chg-sm chg-track-note">
                    Marked as {gate.kind === "tests" ? "tested" : "merged"} by{" "}
                    <b>{displayAgentName(event.byName, "You")}</b> {formatChangeWhen(event.at)}
                  </p>
                ),
              )}
              {stageError ? (
                <p className="chg-sm chg-bad" role="alert">
                  {stageError}
                </p>
              ) : null}
            </div>
          );
        })() : null}

        {detail.release && (!through || detail.release.state === "all") ? <p className="chg-sm chg-release" data-state={detail.release.state}>{releaseWords(detail.release)}</p> : null}
        {detail.mergeCloseEffects ? <VerdictTicketEffectsLines effects={detail.mergeCloseEffects} /> : null}

        {detail.newerThanWords ? <p className="chg-sm chg-outdated">{outdatedWords(detail)}</p> : null}
        {detail.explained && summaryText ? (
          <p className="chg-lead">{summaryText}</p>
        ) : (
          <div className="chg-unexplained">
            <p className="chg-sm">Nobody has explained this change yet.</p>
            {detail.body ? <p className="chg-lead">{detail.body}</p> : null}
          </div>
        )}

        {detail.builderNote ? (
          <section className="chg-section chg-bnote" aria-label="Builder note">
            <h2>
              {detail.builderNoteByName
                ? `Note from ${displayAgentName(detail.builderNoteByName)}`
                : "Builder note"}
            </h2>
            <p>{detail.builderNote}</p>
          </section>
        ) : null}

        <section className="chg-section">
          <h2>{detail.tickets.length === 1 ? "Ticket" : "Tickets"}</h2>
          {detail.tickets.map((ticket) =>
            ticket.itemId && onOpenTicket ? (
              <button
                key={ticket.ref}
                type="button"
                className="chg-tl chg-tl-btn"
                onClick={(event) => onOpenTicket(ticket, event.currentTarget)}
              >
                <i className="changes-status-dot" data-tone={ticketTone(ticket.status)} aria-hidden="true" />
                <small>{ticket.ref}</small>
                <b>{ticket.title || ticket.ref}</b>
                <em>{formatTicketStatus(ticket.status)}</em>
                <ChevronRight className="chg-ico chg-tl-arr" aria-hidden="true" />
              </button>
            ) : (
              <div key={ticket.ref} className="chg-tl">
                <i className="changes-status-dot" data-tone={ticketTone(ticket.status)} aria-hidden="true" />
                <small>{ticket.ref}</small>
                <b>{ticket.title || ticket.ref}</b>
                <em>{formatTicketStatus(ticket.status)}</em>
              </div>
            ),
          )}
          {linking ? (
            <form className="chg-link-form" onSubmit={(e) => void submitLink(e)}>
              <input
                type="text"
                value={ticketInput}
                onChange={(e) => setTicketInput(e.target.value)}
                placeholder="T-12"
                aria-label="Ticket reference"
                autoFocus
              />
              <button type="submit" className="chg-btn chg-btn-main">
                Link
              </button>
              <button
                type="button"
                className="chg-btn"
                onClick={() => {
                  setLinking(false);
                  setLinkError(null);
                }}
              >
                Cancel
              </button>
              {linkError ? (
                <span className="chg-sm chg-bad" role="alert">
                  {linkError}
                </span>
              ) : null}
            </form>
          ) : (
            <button type="button" className="chg-more" onClick={() => setLinking(true)}>
              <Plus className="chg-ico" aria-hidden="true" />
              <span>Link another ticket</span>
            </button>
          )}
        </section>

        {detail.before || detail.now ? (
          <section className="chg-section">
            <h2>Summary</h2>
            <div className="chg-ba">
              <div>
                <h3>Before</h3>
                <p>{detail.before || "—"}</p>
              </div>
              <div>
                <h3>Now</h3>
                <p>{detail.now || "—"}</p>
              </div>
            </div>
          </section>
        ) : null}

        {detail.diagram ? (
          <section className="chg-section" aria-label="Change diagram">
            <h2>Diagram</h2>
            <pre className="chg-diagram">{detail.diagram}</pre>
          </section>
        ) : null}

        {(detail.existingUsed && detail.existingUsed.length > 0) ||
        (detail.rulesChecked && detail.rulesChecked.length > 0) ? (
          <section className="chg-section" aria-label="Existing code and rules">
            <h2>Plan checks</h2>
            {detail.existingUsed && detail.existingUsed.length > 0 ? (
              <div className="chg-plan-group">
                <h3>Reused</h3>
                <ul className="chg-rules">
                  {detail.existingUsed.map((item, idx) => (
                    <li key={`reused-${idx}`}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {detail.rulesChecked && detail.rulesChecked.length > 0 ? (
              <div className="chg-plan-group">
                <h3>Rules checked</h3>
                <ul className="chg-rules">
                  {detail.rulesChecked.map((entry, idx) => (
                    <li key={`rule-${idx}`}>
                      <b>{entry.rule}</b>
                      {entry.link ? <span className="chg-sm"> ({entry.link})</span> : null}
                      {entry.status ? <em className="chg-rule-st">{entry.status}</em> : null}
                      {entry.departure ? <p className="chg-sm">Departure: {entry.departure}</p> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        ) : null}

        {detail.changesArchitecture !== null && detail.changesArchitecture !== undefined ? (
          <section className="chg-section" aria-label="Architecture impact">
            <h2>Changes the architecture</h2>
            <p>
              <b>{detail.changesArchitecture ? "Yes" : "No"}</b>
              {detail.architectureNote ? ` — ${detail.architectureNote}` : ""}
            </p>
            {detail.changesArchitecture ? (
              <div className="chg-arch-row">
                {detail.architectureApproval?.decision === "approved" ? (
                  <p className="chg-sm">
                    Plan approved by{" "}
                    <b>{displayAgentName(detail.architectureApproval.byName, "PM")}</b>
                    {detail.architectureApproval.note ? ` — ${detail.architectureApproval.note}` : ""}
                  </p>
                ) : detail.architectureApproval?.decision === "rejected" ? (
                  <p className="chg-sm chg-bad">
                    Architecture plan stopped by{" "}
                    <b>{displayAgentName(detail.architectureApproval.byName, "PM")}</b>
                    {detail.architectureApproval.note ? ` — ${detail.architectureApproval.note}` : ""}
                  </p>
                ) : (
                  <p className="chg-sm">
                    Waiting for PM approval at the plan before building.
                  </p>
                )}
                {!through && onApproveArchitecture ? (
                  archRejecting ? (
                    <form
                      className="chg-wr"
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (!archRejectNote.trim()) {
                          setArchError("Write why the architecture plan is held.");
                          return;
                        }
                        setArchBusy(true);
                        setArchError(null);
                        void onApproveArchitecture({
                          decision: "rejected",
                          note: archRejectNote.trim(),
                        })
                          .then(() => {
                            setArchRejecting(false);
                            setArchRejectNote("");
                          })
                          .catch((err) =>
                            setArchError(
                              err instanceof Error ? err.message : "Could not save architecture decision.",
                            ),
                          )
                          .finally(() => setArchBusy(false));
                      }}
                    >
                      <input
                        type="text"
                        aria-label="Reason for holding architecture plan"
                        placeholder="Why is this architecture plan held?"
                        value={archRejectNote}
                        onChange={(e) => setArchRejectNote(e.target.value)}
                        autoFocus
                      />
                      <button type="submit" className="chg-btn chg-btn-sm chg-btn-main" disabled={archBusy}>
                        Hold plan
                      </button>
                      <button
                        type="button"
                        className="chg-btn chg-btn-sm"
                        disabled={archBusy}
                        onClick={() => {
                          setArchRejecting(false);
                          setArchRejectNote("");
                          setArchError(null);
                        }}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <div className="chg-vd">
                      {detail.architectureApproval?.decision !== "approved" ? (
                        <button
                          type="button"
                          className="chg-btn chg-btn-sm chg-btn-main"
                          disabled={archBusy}
                          onClick={() => {
                            setArchBusy(true);
                            setArchError(null);
                            void onApproveArchitecture({ decision: "approved" })
                              .catch((err) =>
                                setArchError(
                                  err instanceof Error
                                    ? err.message
                                    : "Could not approve architecture plan.",
                                ),
                              )
                              .finally(() => setArchBusy(false));
                          }}
                        >
                          Approve plan
                        </button>
                      ) : null}
                      {detail.architectureApproval?.decision !== "rejected" ? (
                        <button
                          type="button"
                          className="chg-btn chg-btn-sm"
                          disabled={archBusy}
                          onClick={() => {
                            setArchRejecting(true);
                            setArchError(null);
                          }}
                        >
                          Hold plan
                        </button>
                      ) : null}
                      {detail.architectureApproval ? (
                        <button
                          type="button"
                          className="chg-btn chg-btn-sm"
                          disabled={archBusy}
                          onClick={() => {
                            setArchBusy(true);
                            setArchError(null);
                            void onApproveArchitecture({ decision: "clear" })
                              .catch((err) =>
                                setArchError(
                                  err instanceof Error
                                    ? err.message
                                    : "Could not clear architecture decision.",
                                ),
                              )
                              .finally(() => setArchBusy(false));
                          }}
                        >
                          Take it back
                        </button>
                      ) : null}
                    </div>
                  )
                ) : null}
                {archError ? (
                  <p className="chg-sm chg-bad" role="alert">
                    {archError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {detail.initialPlan || (detail.revisions && detail.revisions.length > 0) ? (
          <section className="chg-section" aria-label="Plan history">
            {detail.initialPlan ? (
              <details className="chg-earlier">
                <summary>
                  <ChevronRight aria-hidden="true" />
                  First plan (before building)
                  {detail.initialPlan.writtenByName
                    ? ` · by ${displayAgentName(detail.initialPlan.writtenByName)}`
                    : ""}
                </summary>
                <div className="chg-init-plan">
                  {detail.initialPlan.title ? (
                    <p>
                      <b>{detail.initialPlan.title}</b>
                    </p>
                  ) : null}
                  {detail.initialPlan.summary ? <p>{detail.initialPlan.summary}</p> : null}
                  {detail.initialPlan.before || detail.initialPlan.now ? (
                    <div className="chg-ba">
                      <div>
                        <h3>Before</h3>
                        <p>{detail.initialPlan.before || "—"}</p>
                      </div>
                      <div>
                        <h3>Planned</h3>
                        <p>{detail.initialPlan.now || "—"}</p>
                      </div>
                    </div>
                  ) : null}
                  {detail.initialPlan.diagram ? (
                    <pre className="chg-diagram">{detail.initialPlan.diagram}</pre>
                  ) : null}
                  {detail.initialPlan.changesArchitecture !== null &&
                  detail.initialPlan.changesArchitecture !== undefined ? (
                    <p className="chg-sm">
                      Changes architecture:{" "}
                      <b>{detail.initialPlan.changesArchitecture ? "Yes" : "No"}</b>
                      {detail.initialPlan.architectureNote
                        ? ` — ${detail.initialPlan.architectureNote}`
                        : ""}
                    </p>
                  ) : null}
                </div>
              </details>
            ) : null}
            {detail.revisions && detail.revisions.length > 0 ? (
              <details className="chg-earlier">
                <summary>
                  <ChevronRight aria-hidden="true" />
                  {detail.revisions.length === 1
                    ? "1 document edit"
                    : `${detail.revisions.length} document edits`}
                </summary>
                <ul className="chg-rules">
                  {detail.revisions.map((rev, idx) => (
                    <li key={`rev-${idx}`} className="chg-sm">
                      <b>{displayAgentName(rev.byName)}</b>
                      {rev.role ? ` (${rev.role})` : ""}
                      {rev.fields && rev.fields.length > 0 ? ` edited ${rev.fields.join(", ")}` : " edited document"}
                      {rev.at ? ` · ${formatChangeWhen(rev.at)}` : ""}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </section>
        ) : null}

        {(detail.documentAdditions && detail.documentAdditions.length > 0) || (!through && onAddDocumentNote) ? (
          <section className="chg-section" aria-label="Document additions">
            <h2>Notes on the plan</h2>
            {detail.documentAdditions && detail.documentAdditions.length > 0 ? (
              <ul className="chg-rules">
                {detail.documentAdditions.map((entry, idx) => {
                  const kindLabel =
                    entry.kind === "better_way"
                      ? "Better way"
                      : entry.kind === "existing_code"
                        ? "What exists already"
                        : entry.kind === "forgotten"
                          ? "Forgotten"
                          : entry.kind === "reply"
                            ? "Reply"
                            : "Note";
                  return (
                    <li key={`add-${idx}-${entry.at ?? 0}`} className="chg-sm">
                      <b>{displayAgentName(entry.byName)}</b>
                      {entry.role ? ` (${entry.role})` : ""} · <b>{kindLabel}</b>
                      {entry.at ? ` · ${formatChangeWhen(entry.at)}` : ""}
                      <p>{entry.text}</p>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="chg-sm">No notes added to this change document yet.</p>
            )}
            {!through && onAddDocumentNote ? (
              docNoteOpen ? (
                (() => {
                  const currentPlanRev = detail.planRevision ?? null;
                  const docNoteStale = docNoteOpenedRevision !== currentPlanRev;
                  return (
                    <div className="chg-arch-reject">
                      {docNoteStale ? (
                        <div className="chg-files-err" role="alert">
                          <span className="chg-sm">
                            The plan changed while you were writing this note. Review the updated plan before adding it.
                          </span>
                          <button
                            type="button"
                            className="chg-btn chg-btn-sm"
                            disabled={docNoteBusy}
                            onClick={() => {
                              setDocNoteOpenedRevision(currentPlanRev);
                              setDocNoteError(null);
                            }}
                          >
                            Use updated plan
                          </button>
                        </div>
                      ) : null}
                      <select
                        aria-label="Document note kind"
                        value={docNoteKind}
                        disabled={docNoteBusy}
                        onChange={(e) => setDocNoteKind(e.target.value as ChangeDocumentAdditionKind)}
                      >
                        <option value="note">Note</option>
                        <option value="better_way">Better way</option>
                        <option value="existing_code">What exists already</option>
                        <option value="forgotten">Forgotten</option>
                        <option value="reply">Reply</option>
                      </select>
                      <input
                        type="text"
                        className="chg-checklist-detail"
                        aria-label="Add note to change document"
                        placeholder="Add a better way, existing code to reuse, or what is missing…"
                        value={docNoteText}
                        disabled={docNoteBusy}
                        onChange={(e) => {
                          setDocNoteText(e.target.value);
                          setDocNoteError(null);
                        }}
                      />
                      <div className="chg-vd">
                        <button
                          type="button"
                          className="chg-btn chg-btn-sm chg-btn-main"
                          disabled={docNoteBusy || docNoteStale || !docNoteText.trim()}
                          onClick={() => {
                            const trimmed = docNoteText.trim();
                            if (!trimmed || docNoteStale) return;
                            setDocNoteBusy(true);
                            setDocNoteError(null);
                            void onAddDocumentNote({
                              text: trimmed,
                              kind: docNoteKind,
                              expectedPlanRevision: docNoteOpenedRevision,
                            })
                              .then(() => {
                                setDocNoteText("");
                                setDocNoteKind("note");
                                setDocNoteOpenedRevision(null);
                                setDocNoteOpen(false);
                              })
                              .catch((err) =>
                                setDocNoteError(err instanceof Error ? err.message : "Could not save note."),
                              )
                              .finally(() => setDocNoteBusy(false));
                          }}
                        >
                          Add to document
                        </button>
                        <button
                          type="button"
                          className="chg-btn chg-btn-sm"
                          disabled={docNoteBusy}
                          onClick={() => {
                            setDocNoteOpen(false);
                            setDocNoteOpenedRevision(null);
                            setDocNoteText("");
                            setDocNoteError(null);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                      {docNoteError ? (
                        <p className="chg-sm chg-bad" role="alert">
                          {docNoteError}
                        </p>
                      ) : null}
                    </div>
                  );
                })()
              ) : (
                <div className="chg-vd">
                  <button
                    type="button"
                    className="chg-btn chg-btn-sm"
                    onClick={() => {
                      setDocNoteOpenedRevision(detail.planRevision ?? null);
                      setDocNoteOpen(true);
                      setDocNoteError(null);
                    }}
                  >
                    Add note
                  </button>
                </div>
              )
            ) : null}
          </section>
        ) : null}

        {implRows.length > 0 ? (
          <section className="chg-section">
            <h2>What it means later</h2>
            <div className="chg-duo">
              {implRows.map(([label, text]) => (
                <p key={label}>
                  <b>{label}</b>
                  {text}
                </p>
              ))}
            </div>
          </section>
        ) : null}

        {detail.tagReason ? (
          <section className="chg-section">
            <h2>
              {detail.tag === "critical"
                ? "Critical, because it touches"
                : detail.tag === "light"
                  ? "Light change"
                  : "Why this tag"}
            </h2>
            <p>{detail.tagReason}</p>
          </section>
        ) : null}

        <section className="chg-section">
          <h2>{activeVerdicts.length > 1 ? "Reviews" : "Review"}</h2>
          {notifyTrouble ? (
            <div className="chg-notify-trouble" role="alert">
              <span>
                The agent was not told{notifyTrouble.detail ? `: ${notifyTrouble.detail}` : "."}
              </span>
              <div className="chg-notify-trouble-actions">
                <button
                  type="button"
                  className="chg-btn chg-btn-sm"
                  disabled={retryBusy}
                  onClick={() => void handleRetryNotify()}
                >
                  Try again
                </button>
                <button
                  type="button"
                  className="chg-btn chg-btn-sm"
                  onClick={() => setNotifyTrouble(null)}
                >
                  Close
                </button>
              </div>
            </div>
          ) : null}
          {detail.needsYou && detail.needsYou.length > 0 ? (
            detail.needsYou.map((ny) => {
              const fallbackReviewer = detail.reviewerName ? displayAgentName(detail.reviewerName) : "An agent";
              const asker = displayAgentName(ny.agentName, fallbackReviewer);
              const askerSeed =
                ny.avatarSeed && !isOpaqueAgentId(ny.avatarSeed) && !isOpaqueSessionId(ny.avatarSeed)
                  ? ny.avatarSeed
                  : seedByName.get(asker);
              const makerTarget = detail.makers.find((m) => m && m !== "?") ?? "builder";
              const isWritingWrong = wrongForId === ny.id;
              const isBusy = answerBusyId === ny.id;
              const isDecision = ny.type === "decision";
              const decisionData = ny.decision ?? null;
              const decisionRef = decisionData?.ref ?? ny.decisionRef ?? null;
              return (
                <div key={ny.id} className="chg-ask-wrap">
                  <div className="chg-ask">
                    <MakerFace name={asker} seed={askerSeed} />
                    <div>
                      <span className="chg-ask-who">
                        <b>{asker}</b> asks you
                      </span>
                      <p className="chg-ask-reason">
                        <b>{ny.reason}</b>
                      </p>
                      {ny.detail && ny.detail !== ny.reason ? <p>{ny.detail}</p> : null}
                    </div>
                  </div>
                  {isDecision ? (
                    <div className="chg-dec-wrap">
                      {decisionData && decisionData.options.length > 0 && onAnswerDecision ? (
                        <div className="chg-dec-opts" role="group" aria-label={`Options for ${decisionData.ref}`}>
                          {decisionData.options.map((opt) => (
                            <button
                              key={opt.key}
                              type="button"
                              className={`chg-dec-opt${opt.recommended ? " is-pick" : ""}`}
                              disabled={isBusy}
                              onClick={() => {
                                setAnswerBusyId(ny.id);
                                setAnswerError(null);
                                void onAnswerDecision(decisionData, opt.key)
                                  .then((res) => {
                                    if (!res.agentNotified && res.agentNotifyError) {
                                      setNotifyTrouble({
                                        detail: res.agentNotifyError,
                                        retry: () => onAnswerDecision(decisionData, opt.key, true),
                                      });
                                    }
                                  })
                                  .catch((err) =>
                                    setAnswerError(err instanceof Error ? err.message : "Could not save answer."),
                                  )
                                  .finally(() => setAnswerBusyId(null));
                              }}
                            >
                              <span className="chg-dec-opt-head">
                                <b>{opt.label}</b>
                                {opt.recommended ? (
                                  <em className="chg-dec-pick">
                                    {asker === "An agent" ? "Suggested" : `${asker}’s pick`}
                                  </em>
                                ) : null}
                              </span>
                              {opt.description ? <small>{opt.description}</small> : null}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      {decisionRef ? (
                        <div className="chg-vd">
                          <button
                            type="button"
                            className="chg-btn"
                            onClick={(event) => {
                              openReferenceOverlay({
                                kind: "decision",
                                alias: decisionRef,
                                from: event.currentTarget,
                              });
                            }}
                          >
                            Open {decisionRef}
                          </button>
                        </div>
                      ) : !decisionData?.options.length ? (
                        <p className="chg-sm">Answer this decision in Needs you.</p>
                      ) : null}
                    </div>
                  ) : onAnswerNeedsYou ? (
                    isWritingWrong ? (
                      <form
                        className="chg-wr"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const trimmed = wrongText.trim();
                          if (!trimmed) {
                            setAnswerError("Write what is wrong before sending.");
                            return;
                          }
                          setAnswerBusyId(ny.id);
                          setAnswerError(null);
                          void onAnswerNeedsYou(ny.id, "wrong", trimmed)
                            .then((res) => {
                              setWrongForId(null);
                              setWrongText("");
                              if (!res.agentNotified && res.agentNotifyError) {
                                setNotifyTrouble({
                                  detail: res.agentNotifyError,
                                  retry: () => onAnswerNeedsYou(ny.id, "wrong", trimmed, true),
                                });
                              }
                            })
                            .catch((err) =>
                              setAnswerError(err instanceof Error ? err.message : "Could not send answer."),
                            )
                            .finally(() => setAnswerBusyId(null));
                        }}
                      >
                        <input
                          type="text"
                          aria-label="What is wrong"
                          placeholder="What is wrong?"
                          value={wrongText}
                          onChange={(e) => setWrongText(e.target.value)}
                          autoFocus
                        />
                        <button type="submit" className="chg-btn chg-btn-main" disabled={isBusy}>
                          Send to {makerTarget}
                        </button>
                        <button
                          type="button"
                          className="chg-btn"
                          onClick={() => {
                            setWrongForId(null);
                            setWrongText("");
                            setAnswerError(null);
                          }}
                        >
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <div className="chg-vd">
                        <button
                          type="button"
                          className="chg-btn chg-btn-main"
                          disabled={isBusy}
                          onClick={() => {
                            setAnswerBusyId(ny.id);
                            setAnswerError(null);
                            void onAnswerNeedsYou(ny.id, "good")
                              .then((res) => {
                                if (!res.agentNotified && res.agentNotifyError) {
                                  setNotifyTrouble({
                                    detail: res.agentNotifyError,
                                    retry: () => onAnswerNeedsYou(ny.id, "good", undefined, true),
                                  });
                                }
                              })
                              .catch((err) =>
                                setAnswerError(err instanceof Error ? err.message : "Could not send answer."),
                              )
                              .finally(() => setAnswerBusyId(null));
                          }}
                        >
                          Good
                        </button>
                        <button
                          type="button"
                          className="chg-btn"
                          disabled={isBusy}
                          onClick={() => {
                            setWrongForId(ny.id);
                            setWrongText("");
                            setAnswerError(null);
                          }}
                        >
                          Something is wrong
                        </button>
                      </div>
                    )
                  ) : null}
                  <p className="chg-sm">The same question stands in Needs you. One answer is enough.</p>
                  {answerError ? (
                    <p className="chg-sm chg-bad" role="alert">
                      {answerError}
                    </p>
                  ) : null}
                </div>
              );
            })
          ) : null}
          {activeVerdicts.length > 0
            ? activeVerdicts.map((v) => {
                const actorLabel = displayAgentName(v.actorName);
                return (
                  <div key={`${v.actorId}-${v.updatedAt}`} className="chg-rev">
                    <MakerFace name={actorLabel} seed={seedByName.get(actorLabel)} />
                    <span className="chg-rev-body">
                      <b>{actorLabel}</b>{" "}
                      {v.verdict === "stop" ? (
                        v.fromBefore ? "stopped it" : <span className="chg-bad">stopped it</span>
                      ) : (
                        "passed it"
                      )}
                      {v.fromBefore ? <span className="chg-sm"> (from before)</span> : null}
                      {v.reason ? <p>{v.reason}</p> : null}
                      {v.ruleRef ? (
                        <p className="chg-sm">
                          <b>Rule cited:</b> {v.ruleRef}
                        </p>
                      ) : null}
                      {v.suggestedRule ? (
                        <p className="chg-sm">
                          <b>Suggested rule for guide:</b> {v.suggestedRule}
                        </p>
                      ) : null}
                      {v.checklist && v.checklist.length > 0 ? (
                        <ul className="chg-rules chg-verdict-chk" aria-label="Reviewer checklist">
                          {v.checklist.map((entry) => (
                            <li key={`${v.actorId}-${entry.id}`} className="chg-sm">
                              <b>{entry.title || "Checklist item"}</b>:{" "}
                              <span className={entry.answer === "no" ? "chg-bad" : undefined}>
                                {entry.answer === "not_checked" ? "not checked" : entry.answer}
                              </span>
                              {entry.detail ? ` — ${entry.detail}` : ""}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {v.fromBefore && v.verdict === "stop" ? (
                        <p className="chg-sm">No longer holds this change.</p>
                      ) : null}
                      {v.ticketEffects ? <VerdictTicketEffectsLines effects={v.ticketEffects} /> : null}
                    </span>
                    {v.actorId === "operator" && onVerdict ? (
                      <button
                        type="button"
                        className="chg-btn chg-btn-sm chg-rev-act"
                        disabled={verdictBusy}
                        onClick={() => {
                          setVerdictBusy(true);
                          setVerdictError(null);
                          void onVerdict("withdraw")
                            .catch((err) =>
                              setVerdictError(err instanceof Error ? err.message : "Could not update verdict."),
                            )
                            .finally(() => setVerdictBusy(false));
                        }}
                      >
                        Take it back
                      </button>
                    ) : null}
                  </div>
                );
              })
            : null}
          {through && activeVerdicts.length === 0 ? <p className="chg-sm">No review was recorded here.</p> : null}
          {!through && !activeVerdicts.some((v) => !v.fromBefore) ? (
            detail.needsYou && detail.needsYou.length > 0 ? null : isOperatorReviewing ? (
              <p className="chg-sm">You are reviewing it.</p>
            ) : detail.reviewerName ? (
              (() => {
                const reviewerLabel = displayAgentName(detail.reviewerName);
                return (
                  <div className="chg-rev">
                    <MakerFace name={reviewerLabel} seed={seedByName.get(reviewerLabel)} />
                    <span>
                      <b>{reviewerLabel}</b> is reviewing it
                    </span>
                  </div>
                );
              })()
            ) : (
              <p className="chg-sm">{planned ? planned + " will review it." : "No reviewer yet."}</p>
            )
          ) : null}
          <EarlierReviews verdicts={detail.verdicts} seedByName={seedByName} onOpenComments={onOpenComments} />
          {activeVerdicts.length === 0
            ? (() => {
                const latestWithdrawn = [...detail.verdicts]
                  .filter((v) => v.verdict === "withdrawn" && v.ticketEffects)
                  .sort((a, b) => b.updatedAt - a.updatedAt)[0];
                return latestWithdrawn?.ticketEffects ? (
                  <VerdictTicketEffectsLines effects={latestWithdrawn.ticketEffects} />
                ) : null;
              })()
            : null}
          {!through && !activeVerdicts.some((v) => v.verdict === "pass" && !v.fromBefore) && passPlanReady && detail.passPlan ? (
            <>
              {detail.passPlan.keptOpen.map((item) => (
                <p key={`plan-kept-${item.ref}`} className="chg-sm">
                  {item.message}
                </p>
              ))}
              {isOperatorReviewing &&
              detail.passPlan.note &&
              detail.passPlan.keptOpen.length === 0 ? (
                <p className="chg-sm">{detail.passPlan.note}</p>
              ) : null}
            </>
          ) : !through && !activeVerdicts.some((v) => v.verdict === "pass" && !v.fromBefore) && !passPlanReady && isOperatorReviewing ? (
            <div className="chg-files-err" role={passPlanFailure ? "alert" : "status"}>
              <span className="chg-sm">
                {passPlanFailure
                  ? passPlanError || "Could not check which tickets this closes. Try again before passing."
                  : "Still reading which tickets this closes…"}
              </span>
              {passPlanFailure && onRetryFiles ? (
                <button type="button" className="chg-btn chg-btn-sm" onClick={onRetryFiles}>
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}
          {!through && onVerdict && !activeVerdicts.some((v) => v.actorId === "operator" && !v.fromBefore) ? (
            isOperatorReviewing ? (
              <>
                {reviewChecklistItems.length > 0 ? (
                  <div className="chg-checklist" aria-label="Review checklist">
                    {reviewChecklistItems.map((item) => {
                      const current = checklistDraft[item.id];
                      const selectAnswer = (answer: "yes" | "no" | "not_checked") => {
                        setChecklistDraft((prev) => {
                          if (prev[item.id]?.answer === answer) {
                            const next = { ...prev };
                            delete next[item.id];
                            return next;
                          }
                          return {
                            ...prev,
                            [item.id]: { answer, detail: prev[item.id]?.detail ?? "" },
                          };
                        });
                        setVerdictError(null);
                      };
                      return (
                        <div key={item.id} className="chg-checklist-row">
                          <div className="chg-checklist-head">
                            <span>
                              <b>
                                {item.number}. {item.title}
                              </b>{" "}
                              <span className="chg-sm">{item.prompt}</span>
                            </span>
                            <div className="chg-checklist-opts" role="group" aria-label={item.title}>
                              {(["yes", "no", "not_checked"] as const).map((choice) => (
                                <button
                                  key={choice}
                                  type="button"
                                  className={`chg-btn chg-btn-sm${current?.answer === choice ? " chg-btn-main" : ""}`}
                                  aria-pressed={current?.answer === choice}
                                  onClick={() => selectAnswer(choice)}
                                >
                                  {choice === "yes" ? "Yes" : choice === "no" ? "No" : "Not checked"}
                                </button>
                              ))}
                            </div>
                          </div>
                          {current && (current.answer === "no" || current.answer === "not_checked") ? (
                            <input
                              type="text"
                              className="chg-checklist-detail"
                              aria-label={`${item.title} detail`}
                              placeholder={
                                current.answer === "no"
                                  ? "Place and reason"
                                  : "Why not checked"
                              }
                              value={current.detail}
                              onChange={(e) => {
                                const val = e.target.value;
                                setChecklistDraft((prev) => ({
                                  ...prev,
                                  [item.id]: { answer: current.answer, detail: val },
                                }));
                              }}
                            />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {checklistDraft.right_way?.answer === "no" || stopRuleRef || stopSuggestedRule ? (
                  <div className="chg-arch-reject" aria-label="Rule for wrong-way hold">
                    <input
                      type="text"
                      className="chg-checklist-detail"
                      aria-label="Rule cited for hold"
                      placeholder="Rule cited (for example AGENTS.md or style guide rule)"
                      value={stopRuleRef}
                      disabled={verdictBusy}
                      onChange={(e) => {
                        setStopRuleRef(e.target.value);
                        setVerdictError(null);
                      }}
                    />
                    <input
                      type="text"
                      className="chg-checklist-detail"
                      aria-label="Suggested rule for guide"
                      placeholder="Or suggest a missing rule to add to the guide"
                      value={stopSuggestedRule}
                      disabled={verdictBusy}
                      onChange={(e) => {
                        setStopSuggestedRule(e.target.value);
                        setVerdictError(null);
                      }}
                    />
                  </div>
                ) : null}
                <div className="chg-vd">
                  <button
                    type="button"
                    className="chg-btn chg-btn-main"
                    disabled={verdictBusy || !passPlanReady || archApprovalPending || checklistHasNegative}
                    onClick={() => {
                      if (!passPlanReady || archApprovalPending || checklistHasNegative) return;
                      const answers = collectChecklistAnswers("pass");
                      if (answers === null) return;
                      setVerdictBusy(true);
                      setVerdictError(null);
                      void onVerdict("pass", answers)
                        .catch((err) =>
                          setVerdictError(err instanceof Error ? err.message : "Could not save verdict."),
                        )
                        .finally(() => setVerdictBusy(false));
                    }}
                  >
                    {!passPlanReady
                      ? passPlanFailure
                        ? "Pass it"
                        : "Still reading…"
                      : detail.passPlan?.buttonLabel || "Pass it"}
                  </button>
                  <button
                    type="button"
                    className="chg-btn"
                    disabled={verdictBusy || commentCount === 0}
                    onClick={() => {
                      const answers = collectChecklistAnswers("stop");
                      if (answers === null) return;
                      const trimmedRule = stopRuleRef.trim() || null;
                      const trimmedSuggested = stopSuggestedRule.trim() || null;
                      if (
                        answers.some((entry) => entry.id === "right_way" && entry.answer === "no") &&
                        !trimmedRule &&
                        !trimmedSuggested
                      ) {
                        setVerdictError(
                          "A hold for the wrong way must cite the broken rule or suggest a rule to add to the guide.",
                        );
                        return;
                      }
                      setVerdictBusy(true);
                      setVerdictError(null);
                      void onVerdict("stop", answers, {
                        ruleRef: trimmedRule,
                        suggestedRule: trimmedSuggested,
                      })
                        .catch((err) =>
                          setVerdictError(err instanceof Error ? err.message : "Could not save verdict."),
                        )
                        .finally(() => setVerdictBusy(false));
                    }}
                  >
                    Stop it
                  </button>
                  <span className="chg-sm">
                    {archApprovalPending
                      ? "Approve the architecture plan above before passing"
                      : checklistHasNegative
                        ? 'Cannot pass with a "No" checklist answer; stop the change instead'
                        : commentCount > 0
                          ? `${commentCount} ${commentCount === 1 ? "comment" : "comments"} on this change`
                          : "To stop it, write a comment first"}
                  </span>
                </div>
              </>
            ) : (
              <div className="chg-vd">
                <button
                  type="button"
                  className="chg-btn"
                  onClick={() => setReviewingSelf(true)}
                >
                  Review it myself
                </button>
              </div>
            )
          ) : null}
          {verdictError ? (
            <p className="chg-sm chg-bad" role="alert">
              {verdictError}
            </p>
          ) : null}
          {detail.mergeApproval ? <MergeApprovalLine approval={detail.mergeApproval} /> : null}

          {detail.mergedAnotherWay ? (
            <div className="chg-res-note" role="status">
              <span className="chg-res-text">
                <b>Merged</b> · came in another way
                {detail.mergedAnotherWay.viaShortOid ? (
                  <>
                    {" "}in <span className="chg-oid">{detail.mergedAnotherWay.viaShortOid}</span>
                  </>
                ) : detail.mergedAnotherWay.viaChangeKey ? (
                  <>
                    {" "}with <span className="chg-oid">{detail.mergedAnotherWay.viaChangeKey}</span>
                  </>
                ) : null}
                {detail.mergedAnotherWay.viaTitle ? ` (${detail.mergedAnotherWay.viaTitle})` : ""}
                {detail.mergedAnotherWay.reason ? ` — ${detail.mergedAnotherWay.reason}` : ""}
              </span>
              {detail.mergedAnotherWay.method === "manual" && onResolve ? (
                <button
                  type="button"
                  className="chg-btn chg-btn-sm"
                  disabled={resolveBusy}
                  onClick={() => {
                    setResolveBusy(true);
                    setResolveError(null);
                    void onResolve({ resolution: "clear" })
                      .catch((err) =>
                        setResolveError(err instanceof Error ? err.message : "Could not update status."),
                      )
                      .finally(() => setResolveBusy(false));
                  }}
                >
                  Take it back
                </button>
              ) : null}
            </div>
          ) : detail.notNeeded ? (
            <div className="chg-res-note" role="status">
              <span className="chg-res-text">
                <b>Not needed any more</b>
                {detail.notNeeded.reason ? ` — ${detail.notNeeded.reason}` : ""}
                {detail.notNeeded.byName ? (
                  <>
                    {" "}· by <b>{displayAgentName(detail.notNeeded.byName, "You")}</b>
                  </>
                ) : null}
              </span>
              {onResolve ? (
                <button
                  type="button"
                  className="chg-btn chg-btn-sm"
                  disabled={resolveBusy}
                  onClick={() => {
                    setResolveBusy(true);
                    setResolveError(null);
                    void onResolve({ resolution: "clear" })
                      .catch((err) =>
                        setResolveError(err instanceof Error ? err.message : "Could not update status."),
                      )
                      .finally(() => setResolveBusy(false));
                  }}
                >
                  Take it back
                </button>
              ) : null}
            </div>
          ) : detail.kind === "branch" && !detail.merged && onResolve && selectedStageId === null ? (
            <div className="chg-res-wrap">
              {resolveMode ? (
                <form
                  className="chg-res-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (resolveMode === "merged" && !resolveVia.trim()) {
                      setResolveError("Name the commit or change it came in with.");
                      return;
                    }
                    if (resolveMode === "not_needed" && !resolveReason.trim()) {
                      setResolveError("Write why this branch is not needed any more.");
                      return;
                    }
                    setResolveBusy(true);
                    setResolveError(null);
                    void onResolve({
                      resolution: resolveMode,
                      via: resolveMode === "merged" ? resolveVia.trim() : null,
                      reason: resolveReason.trim() || null,
                    })
                      .then(() => {
                        setResolveMode(null);
                        setResolveVia("");
                        setResolveReason("");
                      })
                      .catch((err) =>
                        setResolveError(err instanceof Error ? err.message : "Could not save status."),
                      )
                      .finally(() => setResolveBusy(false));
                  }}
                >
                  {resolveMode === "merged" ? (
                    <>
                      <input
                        type="text"
                        aria-label="Commit or change it came in with"
                        placeholder="Commit or change it came in with"
                        value={resolveVia}
                        onChange={(e) => setResolveVia(e.target.value)}
                        autoFocus
                      />
                      <input
                        type="text"
                        aria-label="Optional note"
                        placeholder="Note (optional)"
                        value={resolveReason}
                        onChange={(e) => setResolveReason(e.target.value)}
                      />
                    </>
                  ) : (
                    <input
                      type="text"
                      aria-label="Reason it is not needed any more"
                      placeholder="Why is this branch not needed any more?"
                      value={resolveReason}
                      onChange={(e) => setResolveReason(e.target.value)}
                      autoFocus
                    />
                  )}
                  <div className="chg-res-actions">
                    <button type="submit" className="chg-btn chg-btn-sm chg-btn-main" disabled={resolveBusy}>
                      {resolveMode === "merged" ? "Mark as merged" : "Mark not needed"}
                    </button>
                    <button
                      type="button"
                      className="chg-btn chg-btn-sm"
                      disabled={resolveBusy}
                      onClick={() => {
                        setResolveMode(null);
                        setResolveError(null);
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <div className="chg-res-actions">
                  <button
                    type="button"
                    className="chg-btn chg-btn-sm"
                    onClick={() => {
                      setResolveMode("merged");
                      setResolveError(null);
                    }}
                  >
                    Mark as merged
                  </button>
                  <button
                    type="button"
                    className="chg-btn chg-btn-sm"
                    onClick={() => {
                      setResolveMode("not_needed");
                      setResolveError(null);
                    }}
                  >
                    Not needed any more
                  </button>
                </div>
              )}
            </div>
          ) : null}
          {resolveError ? (
            <p className="chg-sm chg-bad" role="alert">
              {resolveError}
            </p>
          ) : null}
        </section>

        <ProofSection proofs={detail.proofs} builds={detail.builds} seedByName={seedByName} onZoomPicture={onZoomPicture} />

        {detail.children.length > 0 ? (
          <section className="chg-section">
            <div className="chg-h">
              <h2>
                {detail.children.length} {detail.children.length === 1 ? "merge" : "merges"} inside
              </h2>
            </div>
            <div
              className="changes-flow"
              style={{ ["--changes-rail" as string]: "62px" }}
              onMouseLeave={() => setHoveredChild(null)}
            >
              <HistoryFlowSvg
                items={detail.children}
                rowHeight={58}
                railWidth={62}
                hoveredKey={hoveredChild}
                matchFilter={null}
              />
              {detail.children.map((child) => (
                <div
                  key={child.changeKey}
                  className="changes-flow-row"
                  onMouseEnter={() => setHoveredChild(child.changeKey)}
                >
                  <MakerFaces makers={child.makers} agents={child.agents} max={3} />
                  <div className="changes-flow-body">
                    <button
                      type="button"
                      className="changes-row-main"
                      onClick={() => onOpenChild(child)}
                    >
                      <b>{child.title}</b>
                    </button>
                    <small>
                      <span>
                        {child.explained
                          ? child.explanation
                          : child.makers.some((m) => m && m !== "?")
                            ? `by ${makerNames(child.makers)}`
                            : "Maker not known"}
                      </span>
                    </small>
                  </div>
                  <ProofSummary proofs={child.proofs} builds={child.builds} />
                  <span className="changes-end">{formatChangeTime(child.endedAt ?? child.startedAt)}</span>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <section className="chg-section">
          <div className="chg-h">
            <h2>
              <button
                type="button"
                className="chg-h-open"
                title="Open all changes under each other"
                disabled={!hasFilesSnapshot || !orderedFiles.length}
                onClick={() => orderedFiles[0] && onSelectFile(orderedFiles[0].path)}
              >
                Code changes
              </button>
            </h2>
            <span className="chg-sm chg-code-meta">
              {!hasFilesSnapshot ? (
                filesError ? null : "Reading files…"
              ) : (
                <>
                  {detail.filesCount ?? detail.files.length}{" "}
                  {(detail.filesCount ?? detail.files.length) === 1 ? "file" : "files"}
                  {totalAdditions > 0 || totalDeletions > 0 ? (
                    <span className="chg-pmx">
                      {totalAdditions > 0 ? <b>+{totalAdditions}</b> : null}
                      {totalDeletions > 0 ? <u>−{totalDeletions}</u> : null}
                    </span>
                  ) : null}
                </>
              )}
            </span>
            {hasFilesSnapshot && hasSteps ? (
              <div className="chg-seg" role="group" aria-label="Code changes order">
                <button
                  type="button"
                  aria-pressed={effectiveCodeSort === "file"}
                  onClick={() => setCodeSort("file")}
                >
                  By file
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveCodeSort === "order"}
                  onClick={() => setCodeSort("order")}
                >
                  In order
                </button>
              </div>
            ) : null}
          </div>

          {filesError ? (
            <div className="chg-files-err" role="alert">
              <span className="chg-sm">{filesError}</span>
              {onRetryFiles ? (
                <button type="button" className="chg-btn chg-btn-sm" onClick={onRetryFiles}>
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}

          {!hasFilesSnapshot && !filesError ? (
            <PageComing className="chg-coming" shape="rows" label="Reading changed files…" />
          ) : !hasFilesSnapshot ? null : effectiveCodeSort === "order" && hasSteps ? (
            detail.steps.map((step, idx) => (
              <button
                key={`summary-step-${idx}`}
                type="button"
                className="chg-st"
                onClick={() => {
                  const firstPath = step.files[0] ?? orderedFiles[0]?.path;
                  if (firstPath) onSelectFile(firstPath);
                }}
              >
                <i>{idx + 1}</i>
                <span>
                  <b>{step.title}</b>
                  {step.text ? <small>{step.text}</small> : null}
                </span>
                <em>{step.files.map((p) => p.split("/").at(-1)).join(", ")}</em>
              </button>
            ))
          ) : (
            <div className="chg-fl">
              {shownFiles.map((file) => {
                const isOn = activeDiffPath === file.path;
                const isViewed = viewedPaths.has(file.path);
                return (
                  <button
                    key={file.path}
                    type="button"
                    className={`chg-fl-row${isOn ? " is-on" : ""}`}
                    aria-current={isOn ? "true" : undefined}
                    onClick={() => onSelectFile(file.path)}
                  >
                    {isViewed ? <Check className="chg-fl-chk" aria-hidden="true" /> : null}
                    <b title={file.path}>{file.name}</b>
                    <small title={file.path}>{file.directory || ""}</small>
                    {file.binary ? (
                      <span className="chg-pmx chg-pmx-bin">binary</span>
                    ) : (file.additions ?? 0) > 0 || (file.deletions ?? 0) > 0 ? (
                      <span className="chg-pmx">
                        {(file.additions ?? 0) > 0 ? <b>+{file.additions}</b> : null}
                        {(file.deletions ?? 0) > 0 ? <u>−{file.deletions}</u> : null}
                      </span>
                    ) : null}
                    <ChevronRight className="chg-ico chg-fl-go" aria-hidden="true" />
                  </button>
                );
              })}
              {filesFold ? (
                <button type="button" className="chg-fl-more" aria-expanded={allFiles}
                  onClick={() => setAllFilesOf(allFiles ? null : detail.oid)}>
                  <ChevronRight aria-hidden="true" />
                  {allFiles ? "Show fewer files" : `Show ${orderedFiles.length - FILES_SHOWN} more files`}
                </button>
              ) : null}
            </div>
          )}
          {filesLoaded && detail.filesTruncated && allFiles ? (
            detail.filesNextCursor && onLoadMoreFiles ? (
              <div className="chg-files-cut">
                <button
                  type="button"
                  className="chg-btn chg-btn-sm"
                  disabled={loadingMoreFiles}
                  onClick={onLoadMoreFiles}
                >
                  {loadingMoreFiles ? "Reading more files…" : "Show more changed files"}
                </button>
              </div>
            ) : (
              <p className="chg-sm chg-files-cut">Not all changed files are shown.</p>
            )
          ) : null}
        </section>
      </div>
    </section>
  );
}

const NOTHING_ABOVE: readonly Readonly<{ label: string; open(): void }>[] = [];
const TrailStep = () => <span className="chg-trail-sep" aria-hidden="true">/</span>;

const PHONE_EDGE = { phoneEdge: true } as const;

export function ChangeDetailView({
  store,
  projectId,
  repoId,
  oid,
  branch,
  initialChildOid = null,
  backLabel = "Changes",
  above = NOTHING_ABOVE,
  onBack,
  onOpenTicket,
  onOpenDiff,
  onStateChange,
  commentsPort: providedCommentsPort,
  commentDelivery: providedCommentDelivery,
}: {
  store: ChangesStore;
  projectId: string;
  repoId: string;
  oid?: string | null;
  branch?: string | null;
  initialChildOid?: string | null;
  backLabel?: string;
  /** The places the list of changes stands in, the outermost first. */
  above?: readonly Readonly<{ label: string; open(): void }>[];
  onBack?: () => void;
  onOpenTicket?: (ticket: ChangeTicket, from: Element | null) => void;
  onOpenDiff?: (request: ChangeDiffOpenRequest) => void;
  onStateChange?: (patch: { childOid?: string | null }) => void;
  commentsPort?: CommentsPort | null;
  commentDelivery?: CommentDelivery | null;
}) {
  const [childOid, setChildOid] = useState<string | null>(initialChildOid);
  const [zoomPicture, setZoomPicture] = useState<{ src: string; label: string } | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentFocus, setCommentFocus] = useState<ChangeCommentFocus | null>(null);
  const [filesRailActive, setFilesRailActive] = useState(false);
  const [inlineDiffPath, setInlineDiffPath] = useState<string | null>(null);
  const [inlineDiffWide, setInlineDiffWide] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const focusReturnRef = useRef(false);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!focusReturnRef.current) return;
    focusReturnRef.current = false;
    const shell = shellRef.current;
    if (!shell) return;
    const active = document.activeElement;
    if (!active || active === document.body || !shell.contains(active)) {
      shell.focus({ preventScroll: true });
    }
  }, [childOid, zoomPicture, commentsOpen, inlineDiffPath]);

  const rootTarget = useMemo(
    () => (branch ? { branch } : oid ? { oid } : null),
    [oid, branch],
  );
  const childTarget = useMemo(() => (childOid ? { oid: childOid } : null), [childOid]);
  const activeTarget = childTarget ?? rootTarget;

  const rootQuery = useChangeDetailTarget(store, projectId, repoId, rootTarget);
  const childQuery = useChangeDetailTarget(store, projectId, repoId, childTarget);
  const activeQuery = childOid ? childQuery : rootQuery;
  const detail = activeQuery.detail;
  const waited = useRef(false);
  if (activeQuery.loading && !detail) waited.current = true;
  const coming = useKnownChange(store, projectId, { repoId, oid: childOid ?? oid, branch: childOid ? null : branch }, rootQuery.detail?.children);
  const effectiveChangeKey = detail?.changeKey ?? "";

  const viewedPaths = useViewedFiles(effectiveChangeKey);
  const activeViewer = useActiveDiffViewer(effectiveChangeKey);
  const activeDiffPath = activeViewer?.filePath ?? inlineDiffPath;

  // Sync left-rail changed-files visibility with active diff tabs/windows:
  // - when a diff tab/window closes completely, return the left rail back to the project;
  // - if a popped-out window arrives (unless user pressed Back), keep the left rail showing changed files.
  const hadViewerRef = useRef(false);
  const railDismissedRef = useRef(false);
  useEffect(() => {
    if (activeViewer) {
      hadViewerRef.current = true;
      if (!railDismissedRef.current) setFilesRailActive(true);
    } else if (hadViewerRef.current) {
      hadViewerRef.current = false;
      railDismissedRef.current = false;
      setFilesRailActive(false);
    }
  }, [activeViewer]);

  const emptyFilesByPath = useMemo(() => new Map<string, FileDiff>(), []);
  const runtimeCommentsPort = useRuntimeCommentsPort();
  const commentsPort = providedCommentsPort === undefined ? runtimeCommentsPort : providedCommentsPort;
  const primaryMakerId = detail?.agents?.[0]?.id ?? null;
  const runtimeDelivery = useProjectCommentDelivery({
    projectId: providedCommentDelivery === undefined ? projectId : null,
    assigneeId: primaryMakerId,
  });
  const commentDelivery =
    providedCommentDelivery === undefined ? runtimeDelivery : providedCommentDelivery;

  const changeKey = detail?.changeKey;
  const changeTitle = detail?.title;
  const whole = useMemo(
    () => changeSubject(projectId, changeKey === undefined ? null : { changeKey, title: changeTitle ?? "" }),
    [projectId, changeKey, changeTitle],
  );
  const codeComments = useChangeCodeComments(
    commentsPort,
    projectId,
    detail,
    emptyFilesByPath,
    whole,
  );

  const handleSelectThread = useCallback((item: PlacedCodeThread) => {
    setCommentFocus({
      kind: "thread",
      relPath: item.relPath,
      absPath: item.absPath,
      threadAlias: item.thread.alias,
      placementNote: item.note,
      line: item.line,
      endLine: item.endLine,
      quote: item.quote,
      token: {},
    });
    setCommentsOpen(true);
  }, []);

  const handleThreadStarted = useCallback(
    (relPath: string, threadAlias: string) => {
      codeComments.refreshFile(relPath);
      setCommentFocus((prev) =>
        prev && prev.relPath === relPath && prev.kind === "new"
          ? {
              kind: "thread",
              relPath: prev.relPath,
              absPath: prev.absPath,
              threadAlias,
              placementNote: null,
              line: prev.placement.startLine,
              endLine: prev.placement.endLine,
              quote: prev.placement.anchor,
              token: {},
            }
          : prev,
      );
    },
    [codeComments],
  );

  const handleVerdict = useCallback(
    async (
      verdict: "pass" | "stop" | "withdraw",
      checklist?: readonly ReviewChecklistAnswer[],
      extras?: { ruleRef?: string | null; suggestedRule?: string | null },
    ) => {
      if (!detail) return;
      await store.setVerdict(projectId, detail.changeKey, {
        verdict,
        expectedHeadOid: detail.headOid,
        expectedPlanRevision: detail.planRevision ?? null,
        commentId: verdict === "stop" ? codeComments.stopEligibleCommentId : null,
        commentCount: codeComments.userOpenChangeCount,
        checklist,
        ruleRef: verdict === "stop" ? extras?.ruleRef ?? null : null,
        suggestedRule: verdict === "stop" ? extras?.suggestedRule ?? null : null,
      });
      activeQuery.reload();
    },
    [store, projectId, detail, codeComments.stopEligibleCommentId, codeComments.userOpenChangeCount, activeQuery],
  );

  const handleAddDocumentNote = useCallback(
    async (input: {
      text: string;
      kind: ChangeDocumentAdditionKind;
      expectedPlanRevision: number | null;
    }) => {
      if (!detail) return;
      await store.addDocumentNote(projectId, detail.changeKey, {
        text: input.text,
        kind: input.kind,
        expectedPlanRevision: input.expectedPlanRevision,
      });
      activeQuery.reload();
    },
    [store, projectId, detail, activeQuery],
  );

  const handleApproveArchitecture = useCallback(
    async (input: { decision: "approved" | "rejected" | "clear"; note?: string | null }) => {
      if (!detail) return;
      await store.approveArchitecture(projectId, detail.changeKey, {
        ...input,
        expectedPlanRevision: detail.planRevision ?? null,
      });
      activeQuery.reload();
    },
    [store, projectId, detail, activeQuery],
  );

  const handleResolve = useCallback(
    async (input: {
      resolution: "merged" | "not_needed" | "clear";
      via?: string | null;
      reason?: string | null;
    }) => {
      if (!detail) return;
      await store.resolveChange(projectId, detail.changeKey, {
        ...input,
        expectedHeadOid: detail.headOid,
      });
      activeQuery.reload();
    },
    [store, projectId, detail, activeQuery],
  );

  const handleGateEvent = useCallback(
    async (gateId: string, undo: boolean) => {
      if (!detail) return;
      await store.recordGateEvent(projectId, detail.changeKey, { gateId, undo });
      activeQuery.reload();
    },
    [store, projectId, detail, activeQuery],
  );

  const handleAnswerNeedsYou = useCallback(
    async (
      needsYouId: string,
      outcome: "good" | "wrong",
      message?: string,
      retryNotifyOnly = false,
    ): Promise<ChangeAnswerNeedsYouResult> => {
      if (!detail) return { cleared: false, agentNotified: false, agentNotifyError: null };
      const res = await store.answerNeedsYou(projectId, detail.changeKey, {
        needsYouId,
        outcome,
        message: message ?? null,
        retryNotifyOnly,
      });
      if (!retryNotifyOnly) activeQuery.reload();
      return res;
    },
    [store, projectId, detail, activeQuery],
  );

  const handleAnswerDecision = useCallback(
    async (
      decision: ChangeNeedsYouDecision,
      optionKey: string,
      retryNotifyOnly = false,
    ): Promise<ChangeAnswerNeedsYouResult> => {
      if (!detail) return { cleared: false, agentNotified: false, agentNotifyError: null };
      const res = await store.answerDecision(projectId, detail.changeKey, {
        decisionId: decision.id,
        expectedRevision: decision.revision,
        optionKey,
        retryNotifyOnly,
      });
      if (!retryNotifyOnly) activeQuery.reload();
      return res;
    },
    [store, projectId, detail, activeQuery],
  );

  const chooseChild = useCallback(
    (nextChildOid: string | null) => {
      focusReturnRef.current = true;
      setChildOid(nextChildOid);
      setInlineDiffPath(null);
      setInlineDiffWide(false);
      setFilesRailActive(false);
      onStateChange?.({ childOid: nextChildOid });
    },
    [onStateChange],
  );

  const handleSelectFile = useCallback(
    (filePath: string) => {
      if (!detail || !filePath) return;
      railDismissedRef.current = false;
      setFilesRailActive(true);
      const isBranchTarget = !childOid && detail.kind === "branch" && Boolean(detail.branch);
      const targetOid = childOid ?? (isBranchTarget ? null : detail.oid);
      const targetBranch = isBranchTarget ? detail.branch : null;
      const route = requestDiffFile({
        projectId,
        repoId,
        oid: targetOid,
        branch: targetBranch,
        filePath,
        changeKey: detail.changeKey,
      });
      if (route === "routed-popout") {
        // Detached OS window took the file switch — never open a second diff tab.
        return;
      }
      if (route === "routed-local") {
        if (!onOpenDiff) setInlineDiffPath(filePath);
        return;
      }
      if (onOpenDiff) {
        const name = filePath.split("/").at(-1) || filePath;
        onOpenDiff({
          projectId,
          repoId,
          oid: targetOid,
          branch: targetBranch,
          filePath,
          changeKey: detail.changeKey,
          title: name,
        });
      } else {
        setInlineDiffPath(filePath);
      }
    },
    [detail, childOid, projectId, repoId, onOpenDiff],
  );

  const handleExitFilesRail = useCallback(() => {
    railDismissedRef.current = true;
    setFilesRailActive(false);
  }, []);

  const handleCloseInlineDiff = useCallback(() => {
    focusReturnRef.current = true;
    setInlineDiffPath(null);
    setInlineDiffWide(false);
    setFilesRailActive(false);
  }, []);

  const handleShellKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      if (zoomPicture) {
        event.stopPropagation();
        focusReturnRef.current = true;
        setZoomPicture(null);
      } else if (commentsOpen) {
        event.stopPropagation();
        focusReturnRef.current = true;
        setCommentsOpen(false);
        setCommentFocus(null);
      } else if (inlineDiffPath) {
        event.stopPropagation();
        handleCloseInlineDiff();
      } else if (childOid) {
        event.stopPropagation();
        chooseChild(null);
      } else if (onBack) {
        event.stopPropagation();
        onBack();
      }
    }
  };

  const layout = useLayoutPortOptional();
  const handleOpenTicket = useCallback(
    (ticket: ChangeTicket, from: Element | null) => {
      if (onOpenTicket) {
        onOpenTicket(ticket, from);
        return;
      }
      // Without a board on the screen nobody else opens it. At the right, so the change stays where it is.
      if (ticket.itemId && openTicketAnywhere(ticket.itemId, "rail", from) === "fallback") {
        if (layout) openTaskTab(layout, ticket.ref, "rail");
      }
    },
    [onOpenTicket, layout],
  );

  const assign = useMemo<Assigning | null>(() => detail && !detail.historical && commentDelivery ? {
    agents: assignableAgents(commentDelivery),
    to: async (role, agentId) => {
      const behind = await store.assign(projectId, detail.changeKey, role, agentId);
      activeQuery.reload();
      return behind;
    },
  } : null, [activeQuery, commentDelivery, detail, projectId, store]);

  const handleLinkTicket = useCallback(
    async (ticketRef: string) => {
      if (!detail) return;
      await store.linkTicket(projectId, detail.changeKey, ticketRef, false);
      activeQuery.reload();
    },
    [store, projectId, detail, activeQuery],
  );

  const parentTitle = rootQuery.detail?.title ?? "Change";
  useShownHere(detail && {
    words: "this change",
    text: `"${detail.title}", ${detail.branch ? `branch ${detail.branch} at ` : "commit "}${detail.shortOid}${detail.repoPath ? ` in ${detail.repoPath}` : ""}`,
    agent: detail.agents[0]?.id || detail.agents[0]?.name,
  });
  const showInlineDiff = Boolean(!onOpenDiff && inlineDiffPath && detail);
  const phone = usePhoneLayout();
  const sideInRail = useSideInRail();
  useSurfaceHeader(phone ? PHONE_EDGE : null);
  // On the phone each of these lies over the page; Back takes it away again.
  usePhonePreview(phone && (Boolean(childOid) || commentsOpen || showInlineDiff), () => {
    if (showInlineDiff) handleCloseInlineDiff();
    else if (commentsOpen) { setCommentsOpen(false); setCommentFocus(null); }
    else chooseChild(null);
  });

  return (
    <div className="chg-shell" ref={shellRef} tabIndex={-1} onKeyDown={handleShellKeyDown}>
      {(filesRailActive || sideInRail) && detail && detail.files.length > 0 ? (
        <WindowList kind="files" label="Files">
          <ChangeFilesTree
            files={detail.files}
            activePath={activeDiffPath}
            viewedPaths={viewedPaths}
            onSelectFile={handleSelectFile}
            onBack={sideInRail ? undefined : handleExitFilesRail}
          />
        </WindowList>
      ) : null}

      {phone && detail && commentsPort && !commentsOpen && !showInlineDiff ? <button type="button" className="lens-phone-say" onClick={() => setCommentsOpen(true)}>Say what you think<MessageSquare aria-hidden="true" size={18} /></button> : null}
      {phone ? null : <header className="chg-bar">
        <nav className="chg-trail" aria-label="Where you are">
          {childOid ? (
            <button
              type="button"
              className="chg-back"
              aria-label="Back to parent change"
              onClick={() => chooseChild(null)}
            >
              <ArrowLeft className="chg-ico" aria-hidden="true" />
            </button>
          ) : onBack ? (
            <button
              type="button"
              className="chg-back"
              aria-label={`Back to ${backLabel}`}
              onClick={onBack}
            >
              <ArrowLeft className="chg-ico" aria-hidden="true" />
            </button>
          ) : null}

          {above.map(({ label, open }, n) => (
            <Fragment key={n}>
              <button type="button" className="chg-trail-above" onClick={open}>
                {label}
              </button>
              <TrailStep />
            </Fragment>
          ))}
          {onBack ? (
            <>
              <button type="button" onClick={onBack}>
                {backLabel}
              </button>
              <TrailStep />
            </>
          ) : null}

          {childOid ? (
            <>
              <button
                type="button"
                className="chg-trail-mid"
                title={parentTitle}
                onClick={() => chooseChild(null)}
              >
                {parentTitle}
              </button>
              <TrailStep />
              <span className="chg-trail-here" title={detail?.title}>
                {detail?.title ?? coming.known?.title ?? "Merge"}
              </span>
            </>
          ) : (
            <span className="chg-trail-here" title={detail?.title}>
              {detail?.title ?? coming.known?.title ?? "Change"}
            </span>
          )}
        </nav>

        {commentsPort ? (
          <button
            type="button"
            className="chg-cb"
            aria-pressed={commentsOpen}
            aria-label={
              codeComments.openChangeCount > 0 ? `Comments, ${codeComments.openChangeCount}` : "Comments"
            }
            title="Comments"
            onClick={() => {
              focusReturnRef.current = true;
              setCommentsOpen((was) => {
                if (was) setCommentFocus(null);
                return !was;
              });
            }}
          >
            <MessageSquare className="chg-ico" aria-hidden="true" />
            {codeComments.openChangeCount > 0 ? <span>{codeComments.openChangeCount}</span> : null}
          </button>
        ) : null}
      </header>}

      {detail && activeQuery.error ? (
        <div className="chg-refresh-err" role="alert">
          <span>{activeQuery.error}</span>
          <button type="button" className="chg-btn chg-btn-sm" onClick={activeQuery.reload}>
            Try again
          </button>
        </div>
      ) : null}

      {activeQuery.loading && !detail ? (
        <ChangeComing known={coming.known} gates={coming.gates} branch={childOid ? null : branch} />
      ) : activeQuery.error && !detail ? (
        <div className="chg-stage">
          <section className="chg-pane">
            <div className="chg-in" role="alert">
              <p>{activeQuery.error}</p>
              <button type="button" className="chg-btn" onClick={activeQuery.reload}>
                Try again
              </button>
            </div>
          </section>
        </div>
      ) : detail ? (
        <div
          ref={stageRef}
          data-arrives={waited.current || undefined}
          className={`chg-stage${showInlineDiff ? (inlineDiffWide ? " is-wd" : " is-rrd") : ""}${!showInlineDiff && commentsOpen && !sideInRail ? " is-withp" : ""}`}
        >
          <ExplainedPane
            detail={detail}
            refreshing={activeQuery.loading || activeQuery.loadingFiles}
            refreshError={activeQuery.error}
            filesError={activeQuery.filesError}
            loadingMoreFiles={activeQuery.loadingMoreFiles}
            activeDiffPath={activeDiffPath}
            viewedPaths={viewedPaths}
            onSelectFile={handleSelectFile}
            onRetryFiles={activeQuery.retryFiles}
            onLoadMoreFiles={activeQuery.loadMoreFiles}
            onOpenChild={(child) => chooseChild(child.oid)}
            onOpenTicket={handleOpenTicket}
            onLinkTicket={handleLinkTicket}
            assign={assign}
            onZoomPicture={setZoomPicture}
            commentCount={codeComments.userOpenChangeCount}
            onOpenComments={() => setCommentsOpen(true)}
            onVerdict={handleVerdict}
            onAddDocumentNote={handleAddDocumentNote}
            onApproveArchitecture={handleApproveArchitecture}
            onResolve={handleResolve}
            onGateEvent={handleGateEvent}
            onAnswerNeedsYou={handleAnswerNeedsYou}
            onAnswerDecision={handleAnswerDecision}
          />
          {showInlineDiff ? (
            <div className="chg-rr">
              <ChangeDiffView
                store={store}
                projectId={projectId}
                repoId={repoId}
                oid={activeTarget && "oid" in activeTarget ? activeTarget.oid : null}
                branch={activeTarget && "branch" in activeTarget ? activeTarget.branch : null}
                filePath={inlineDiffPath!}
                changeKey={detail.changeKey}
                detail={detail}
                standalone
                wide={inlineDiffWide}
                onToggleWide={() => setInlineDiffWide((was) => !was)}
                onFileChange={(nextPath) => setInlineDiffPath(nextPath)}
                onClose={handleCloseInlineDiff}
                commentsPort={commentsPort}
                commentDelivery={commentDelivery}
              />
            </div>
          ) : commentsOpen ? (
            <WindowSide id="comments" label="Comments" badge={codeComments.openChangeCount || null} className="chg-side" asked={commentFocus}>
              <ChangeCommentsPanel
                projectId={projectId}
                commentsPort={commentsPort}
                delivery={commentDelivery}
                whole={whole}
                wholeThreads={codeComments.wholeThreads}
                changeThreads={codeComments.changeThreads}
                otherThreads={codeComments.otherThreads}
                focus={commentFocus}
                error={codeComments.error}
                onSelectThread={handleSelectThread}
                onClearFocus={() => setCommentFocus(null)}
                onClose={() => {
                  focusReturnRef.current = true;
                  setCommentsOpen(false);
                  setCommentFocus(null);
                }}
                onThreadStarted={handleThreadStarted}
              />
            </WindowSide>
          ) : null}
          <ColumnMotion within={stageRef} column=".chg-rr, .chg-panel" open={Boolean(showInlineDiff || (commentsOpen && !sideInRail))} />
        </div>
      ) : null}

      {zoomPicture ? (
        <button
          type="button"
          className="chg-full"
          aria-label="Close picture"
          onClick={() => {
            focusReturnRef.current = true;
            setZoomPicture(null);
          }}
        >
          <img src={zoomPicture.src} alt={zoomPicture.label} />
        </button>
      ) : null}
    </div>
  );
}
