// What each kind's peek shows, from real data only:
// ticket = ring, number, state, age, the full title, the assignee, and the
// description as the card draws it (capped, fading); decision = mark, title,
// context, state, the chosen option and who answered (or the options and the
// suggested one); channel = its latest two messages; agent = state and what
// it is on; file = the lines at the reference, the first lines, or a
// thumbnail; message = sender, where, first lines. Every value is drawn as
// text; a description goes through the card's own safe Markdown renderer.
// Something missing shows its missing state; something unreadable shows
// nothing more than the chip already says.
import { CopySign } from "@/ui/design/motion/CopyWords";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { Check, CheckCircle2, ExternalLink, MessageSquareWarning, PanelRight, SquareArrowOutUpRight, RotateCcw } from "lucide-react";
import { fileNameOf, folderOf, insideOf } from "@/files/paths";
import { cn } from "@/lib/utils";
import { humanDecisionAskerLabel } from "@/lib/humanLabels";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { ProjectThemeScope } from "@/ui/extensions/projects-dashboard/ProjectThemeScope";
import { Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { ticketStage, ticketStatusLabel } from "./ticketStatus";
import { TaskDescription } from "@/ui/extensions/action-board/ActionBoardTaskOpen";
import { descriptionPreviewText } from "@/ui/extensions/action-board/taskDescriptionText";
import { PriorityGlyph } from "@/ui/extensions/action-board/ActionBoardShared";
import {
  formatActorDisplay,
  formatUpdateSummary,
  isLegacyCliDuplicateNote,
  PRIORITY_LABEL,
} from "@/ui/extensions/action-board/actionBoardModel";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "@/ui/extensions/action-board/ticketOwnerNames";
import { updateKindSpec } from "@/ui/extensions/action-board/ActionBoardLatestUpdateMark";
import {
  findAuthoritativeActionBoardItemByRef,
  useActionBoardTicketUpdater,
} from "@/ui/extensions/action-board/actionBoardStore";
import { ticketBrief } from "@/stores/actionables/actionables";
import { toast } from "@/stores/toasts";
import { useTicketCloseAction } from "@/stores/extensions/ticketClose";
import { TicketCloseNoticeBanner, TicketClosePanel } from "@/ui/features/tickets/TicketCloseControls";
import {
  lensRuntimeVisit,
  lensRuntimeVisitFor,
  useLensRuntimeOptional,
  type ActionDecision,
  type LensRuntimeContract,
  type PersistedActionItem,
} from "@/runtime";
import type { ActionItemLatestUpdate } from "@/runtime/types/projects";
import { useReferenceProjectName } from "../useProjectReferenceScope";
import { ProjectReferenceScope, ReferenceText } from "../ReferenceLink";
import {
  hasScopedChannelPeekSession,
  parseScopedReferenceKindOwner,
  scopedPeekKey,
  subscribeScopedReferences,
  type ReferencePeekData,
  type ReferencePeekMessage,
  type ReferenceScope as ReferenceScopeValue,
} from "../references";
import {
  peekRegistryRevision,
  resolvePeekOwnerForReferenceKind,
  subscribePeekRegistry,
} from "../peekProtocol";
import { ProtocolPeekCard } from "./ProtocolPeekCard";
import { PeekMessageBody } from "./PeekMessageBody";
import { decodePeekMessageText } from "./peekMessageContent";
import {
  onReferenceDataInvalidate,
  onReferenceDataResetForTests,
  refreshReferenceData,
  useReferenceData,
  type ReferenceDataState,
} from "./referenceData";
import {
  aliasKey,
  useAliasData,
  filePeekLoader,
  useSymbolData,
  scopedPeekLoader,
  type FilePeek,
} from "./referenceLoaders";
import { AgentMark, ChannelMark, DecisionMark, FileMark, fileMarkType, MessageMark, SymbolMark, peerColour, splitPeerAgentName, TicketMark } from "./ReferenceChip";
import { HarnessIcon } from "./HarnessIcon";
import { PersonChip } from "./kindChips";
import { loadDiscussionRecent, loadDiscussionThreadState, type DiscussionRecent, takesReply, type DiscussionThreadState, type ShownDiscussion } from "./discussionReference";
import { commentEntryView } from "@/ports/comments/commentEntries";
import { DecisionPeekOptions, DecisionReopen } from "./DecisionPeekOptions";
import { QuestionPeek } from "./QuestionPeek";
import { CommitPeekCard, ProjectPagePeekCard } from "./WorkPeekCards";
import type { SymbolLinkTarget } from "@/ui/features/projects/symbolUri";
import { DiscussionThreadFoot, PeekCommentRow, PeekDiscussion } from "./PeekDiscussion";
import "./filePeek.css";
import { WaveLines } from "@/ui/design/primitives/WaveLines";
import { PeekScene } from "./PeekScene";
import { CopyPeekRef, PeekHeaderTools, PeekFoot as Foot } from "./PeekFoot";
import { PeekBase, PeekBody, PeekFrame, PeekHead, PeekShell, revealInPeek } from "./PeekShell";
import { Picture } from "@/ui/theme-views/Picture";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import { AgentPeekCard } from "./AgentPeekCard";
import { PeekPlace, type PeekParts } from "./PeekPlace";
import { ChannelPeekCard } from "./ChannelPeekCard";
import { useCancelPeekAction, usePeekKeepOpen, type PeekActions, type PeekTarget } from "./ReferencePeek";

const NO_PEEK_REG_SUB = () => () => {};

type CardProps = {
  target: PeekTarget;
  channelFrame?: (body: ReactElement) => ReactElement;
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
  focusInputRequest?: number;
};

export default function PeekCard(props: CardProps) {
  const { target } = props;
  useSyncExternalStore(
    target.kind === "scoped" ? subscribePeekRegistry : NO_PEEK_REG_SUB,
    peekRegistryRevision,
    peekRegistryRevision,
  );
  if (target.kind === "discussion") return (
    <ProjectThemeScope projectId={target.discussion.projectId} tab="threads">
      <DiscussionPeek {...props} discussion={target.discussion} />
    </ProjectThemeScope>
  );
  if (target.kind === "question") return <QuestionPeek {...props} target={target} />;
  if (target.kind === "ticket") return <TicketPeek {...props} alias={target.alias} />;
  if (target.kind === "decision") return <DecisionPeek {...props} alias={target.alias} />;
  if (target.kind === "file") {
    return (
      <FilePeekCard
        key={JSON.stringify([target.path, target.line, target.projectId])}
        {...props}
        path={target.path}
        line={target.line}
        projectId={target.projectId ?? null}
        pending={target.pending}
        unavailable={target.unavailable}
      />
    );
  }
  if (target.kind === "commit") return <CommitPeekCard {...props} commit={target.commit} projectId={target.projectId} />;
  if (target.kind === "project-page") return <ProjectPagePeekCard {...props} page={target.page} />;
  if (target.kind === "symbol") return <SymbolPeek {...props} symbol={target.symbol} projectId={target.projectId} />;
  if (target.kind === "person") return <PersonPeek {...props} name={target.name} role={target.role} state={target.state} />;
  if (target.kind === "protocol") {
    return (
      <ProtocolPeekCard
        target={target.target}
        scope={target.scope}
        actions={props.actions}
        expanded={props.expanded}
        onExpand={props.onExpand}
        onClose={props.onClose}
      />
    );
  }
  if (target.kind === "scoped") {
    // Dispatch once: if the owning plugin bound a shared peek protocol provider for this
    // reference kind, dispatch exclusively through it (null/denied/error ends the visit cleanly).
    const parsedOwner = parseScopedReferenceKindOwner(target.reference.kind);
    const protocolOwner = parsedOwner
      ? resolvePeekOwnerForReferenceKind(parsedOwner.pluginId, parsedOwner.localKind)
      : null;
    if (protocolOwner) {
      return (
        <ProtocolPeekCard
          target={{
            plugin: protocolOwner.pluginId,
            kind: protocolOwner.declaration.id,
            id: target.entry.id,
          }}
          scope={target.scope}
          actions={props.actions}
          expanded={props.expanded}
          onExpand={props.onExpand}
          onClose={props.onClose}
        />
      );
    }
  }
  if (target.kind === "scoped" && target.style === "agent") {
    return (
      <AgentPeekCard
        target={{ ...target, style: "agent" }}
        actions={props.actions}
        expanded={props.expanded}
        onExpand={props.onExpand}
        onClose={props.onClose}
        focusInputRequest={props.focusInputRequest}
      />
    );
  }
  if (target.kind === "scoped" && target.style === "channel" && hasScopedChannelPeekSession(target.reference)) {
    return (
      <ChannelPeekCard
        target={{ ...target, style: "channel" }}
        actions={props.actions}
        expanded={props.expanded}
        onExpand={props.onExpand}
        onClose={props.onClose}
        channelFrame={props.channelFrame}
      />
    );
  }
  return <ScopedPeek {...props} />;
}

// ---- foot ------------------------------------------------------------------

/** A thing that cannot be opened: the foot says so and offers nothing (no open, no pin). */
function UnavailableFoot({ text }: { text: string }) {
  return (
    <div className="lens-peek-foot" data-unavailable="true">
      <span className="lens-peek-go"><span>{text}</span></span>
    </div>
  );
}

const DISCUSSION_PEEK_CACHE_MAX = 64;
const DISCUSSION_PEEK_CACHE_TTL_MS = 5 * 60_000;
type CachedDiscussionPeek = {
  recent?: DiscussionRecent;
  threadState?: DiscussionThreadState | null;
  at: number;
};
const discussionPeekCache = new Map<string, CachedDiscussionPeek>();

const FILE_PEEK_CACHE_MAX = 64;
const FILE_PEEK_CACHE_TTL_MS = 60_000;
const FILE_PEEK_CACHE_MAX_BYTES = 16 * 1024;
type CachedFilePeek = Readonly<{
  state: ReferenceDataState<FilePeek>;
  canonical: string;
  at: number;
}>;
let filePeekCaches = new WeakMap<LensRuntimeContract, Map<string, CachedFilePeek>>();

onReferenceDataInvalidate((prefixes) => {
  if (prefixes.some((p) => "ref:discussion:".startsWith(p) || p.startsWith("ref:discussion:"))) {
    discussionPeekCache.clear();
  }
});
onReferenceDataResetForTests(() => {
  discussionPeekCache.clear();
  filePeekCaches = new WeakMap();
});

function discussionPeekCacheKey(visit: number, discussion: ShownDiscussion): string {
  return `${visit}\0${discussion.threadId}\0${discussion.threadRef}`;
}

function readDiscussionPeekCache(visit: number, discussion: ShownDiscussion): CachedDiscussionPeek | null {
  const key = discussionPeekCacheKey(visit, discussion);
  const hit = discussionPeekCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > DISCUSSION_PEEK_CACHE_TTL_MS) {
    discussionPeekCache.delete(key);
    return null;
  }
  discussionPeekCache.delete(key);
  discussionPeekCache.set(key, hit);
  return hit;
}

function writeDiscussionPeekCache(
  visit: number,
  discussion: ShownDiscussion,
  patch: Partial<Pick<CachedDiscussionPeek, "recent" | "threadState">>,
): void {
  const key = discussionPeekCacheKey(visit, discussion);
  const prev = readDiscussionPeekCache(visit, discussion);
  const next: CachedDiscussionPeek = {
    ...(prev ?? {}),
    ...patch,
    at: Date.now(),
  };
  discussionPeekCache.delete(key);
  discussionPeekCache.set(key, next);
  while (discussionPeekCache.size > DISCUSSION_PEEK_CACHE_MAX) {
    const oldest = discussionPeekCache.keys().next().value;
    if (oldest === undefined) break;
    discussionPeekCache.delete(oldest);
  }
}

function filePeekCacheKey(visit: number, projectId: string | null, path: string, line: number | undefined): string {
  return `${visit}\0${projectId ?? ""}\0${path}\0${line ?? ""}`;
}

function estimateFilePeekBytes(data: FilePeek): number {
  if (data.type === "metadata" || data.type === "folder") return 64;
  if (data.type === "image") return 64 + (data.src ? 2 * data.src.length : 0);
  let chars = 0;
  for (const line of data.lines) chars += line.length;
  return 64 + 2 * chars;
}

function readFilePeekCache(
  runtime: LensRuntimeContract | null,
  visit: number | null,
  projectId: string | null,
  path: string,
  line: number | undefined,
): CachedFilePeek | null {
  if (!runtime || visit === null) return null;
  const bucket = filePeekCaches.get(runtime);
  if (!bucket) return null;
  const key = filePeekCacheKey(visit, projectId, path, line);
  const hit = bucket.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > FILE_PEEK_CACHE_TTL_MS) {
    bucket.delete(key);
    return null;
  }
  bucket.delete(key);
  bucket.set(key, hit);
  return hit;
}

function writeFilePeekCache(
  runtime: LensRuntimeContract | null,
  visit: number | null,
  projectId: string | null,
  path: string,
  line: number | undefined,
  state: ReferenceDataState<FilePeek>,
  canonical: string | null,
): void {
  if (!runtime || visit === null) return;
  const key = filePeekCacheKey(visit, projectId, path, line);
  const bucket = filePeekCaches.get(runtime);
  if (state.status !== "ready" || !canonical || estimateFilePeekBytes(state.data) > FILE_PEEK_CACHE_MAX_BYTES) {
    bucket?.delete(key);
    return;
  }
  const targetBucket = bucket ?? new Map<string, CachedFilePeek>();
  if (!bucket) filePeekCaches.set(runtime, targetBucket);
  targetBucket.delete(key);
  targetBucket.set(key, { state, canonical, at: Date.now() });
  while (targetBucket.size > FILE_PEEK_CACHE_MAX) {
    const oldest = targetBucket.keys().next().value;
    if (oldest === undefined) break;
    targetBucket.delete(oldest);
  }
}

function DiscussionPeek({ discussion, ...props }: CardProps & { discussion: ShownDiscussion }) {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime) ?? lensRuntimeVisit();
  const cached = readDiscussionPeekCache(visit, discussion);
  const [read, setRead] = useState<{ target: ShownDiscussion; result: DiscussionRecent } | undefined>(
    () => (cached?.recent ? { target: discussion, result: cached.recent } : undefined),
  );
  const [threadState, setThreadState] = useState<{ target: ShownDiscussion; state: DiscussionThreadState | null } | undefined>(
    () => (cached && cached.threadState !== undefined ? { target: discussion, state: cached.threadState } : undefined),
  );
  const comments = useRuntimeCommentsPort();
  useEffect(() => {
    let pending: AbortController;
    function refresh() {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const settle = (result: DiscussionRecent) => {
        if (controller.signal.aborted) return;
        if (result.status !== "unavailable") {
          writeDiscussionPeekCache(visit, discussion, { recent: result });
        } else {
          discussionPeekCache.delete(discussionPeekCacheKey(visit, discussion));
        }
        setRead({ target: discussion, result });
      };
      void loadDiscussionRecent(discussion, controller.signal).then(settle, () => settle({ status: "unavailable" }));
      void loadDiscussionThreadState(discussion, controller.signal).then(state => {
        if (controller.signal.aborted) return;
        if (state !== null) {
          writeDiscussionPeekCache(visit, discussion, { threadState: state });
        } else {
          const existing = readDiscussionPeekCache(visit, discussion);
          if (existing) writeDiscussionPeekCache(visit, discussion, { threadState: null });
        }
        setThreadState({ target: discussion, state });
      }, () => undefined);
    }
    const { ownerKind, ownerId } = discussion;
    const unsubscribe = comments?.subscribe(change => {
      if (change.threadId && change.threadId !== discussion.threadId) return;
      if (change.subjectKind && change.subjectKind !== discussion.ownerKind) return;
      if (change.subjectKey && change.subjectKey !== discussion.ownerId) return;
      refresh();
    }, ownerKind === "task" ? { kind: ownerKind, taskId: ownerId } : ownerKind === "decision" ? { kind: ownerKind, decisionId: ownerId } : undefined);
    refresh();
    return () => {
      unsubscribe?.();
      pending.abort();
    };
  }, [comments, discussion, visit]);
  const current = read?.target === discussion ? read.result : (cached?.recent ?? null);
  const recent = current?.status === "entries" ? current : null;
  const replies = recent?.replies ?? null;
  const thread = threadState?.target === discussion ? threadState.state : (cached?.threadState ?? null);
  const closed = thread ? thread.state === "closed" &&
    !(discussion.ownerKind === "decision" && thread.closedReason === "decision decided") : null;
  return (
    <PeekShell head={
      <div className="lens-peek-v2-header">
        <div className="lens-peek-v2-bar">
          <MessageMark /> Discussion
          {replies !== null && <small className="lens-discussion-count">{replies === 0 ? "No replies" : `${replies} ${replies === 1 ? "reply" : "replies"}`}</small>}
          <PeekHeaderTools {...props} />
        </div>
        <div className="lens-peek-title">{discussion.threadTitle || discussion.ownerTitle}</div>
      </div>
    } foot={takesReply(discussion)
      ? <DiscussionThreadFoot discussion={discussion} closed={closed} actions={props.actions} onClose={props.onClose} />
      : <Foot {...props} hideExpand />}>
      {recent ? (
        <ol className="lens-discussion-recent" aria-label="Latest comments">
          {recent.entries.map(entry => {
            const view = commentEntryView(entry);
            return <PeekCommentRow key={view.id} entry={view} text={props.expanded ? view.body : firstLines(view.body)} />;
          })}
        </ol>
      ) : current && <div className="lens-peek-row-cont"><div className="lens-peek-note">{current.status === "empty" ? "No comments yet." : "Latest comments unavailable."}</div></div>}
    </PeekShell>
  );
}

function Loading() {
  return <div className="lens-peek-loading" aria-hidden="true" />;
}

function Missing({ lead, title, note, hideExpand, showClose, ...foot }: Omit<CardProps, "target"> & { lead: JSX.Element; title: string; note: string; hideExpand?: boolean; showClose?: boolean }) {
  return (
    <PeekShell head={
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="missing">{lead}</span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who">{title}</span>
            <span className="lens-peek-state lens-peek-st-blocked">Not found</span>
          </div>
        </div>
      </div>
    } foot={<Foot {...foot} hideExpand={hideExpand} showClose={showClose} />}>
      <div className="lens-peek-note">{note}</div>
    </PeekShell>
  );
}

/** Unreadable here: the name only, no error. */
function Plain({ lead, title, open, ...foot }: Omit<CardProps, "target"> & { lead: JSX.Element; title: string; open?: () => void }) {
  return (
    <PeekShell head={
      <div className="lens-peek-row">
        {open ? <button type="button" className="lens-peek-lead lens-agent-lane-trigger" aria-label={`Open ${title}’s lane`} onClick={open}>{lead}</button> : <span className="lens-peek-lead">{lead}</span>}
        <div className="lens-peek-main">
          <div className="lens-peek-l1">{open ? <button type="button" className="lens-peek-who lens-agent-lane-trigger" onClick={open}>{title}</button> : <span className="lens-peek-who">{title}</span>}</div>
        </div>
      </div>
    } foot={<Foot {...foot} />} />
  );
}

// ---- ticket ----------------------------------------------------------------

const STAGE_CLASS: Record<string, string> = {
  backlog: "lens-peek-st-back",
  todo: "lens-peek-st-todo",
  in_progress: "lens-peek-st-doing",
  in_review: "lens-peek-st-review",
  blocked: "lens-peek-st-blocked",
  done: "lens-peek-st-done",
  cancelled: "lens-peek-st-cancel",
};

const LEFT_COMPACT_LIMIT = 4;
const DATE_STAMP_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?(?:\s*[A-Z]{2,5})?\s*(?:[—–:-]\s*)?/;
const NOW_HEADER_RE = /^\s*(?:\*\*|__)?now(?:\s*\([^)\n]*\))?\s*:(?:\*\*|__)?\s*(.*)$/i;
const SECTION_HEAD_RE = /^\s*(?:---|(?:\*\*|__)?[A-Z][\w ]{0,30}(?:\s*\([^)\n]*\))?\s*:(?:\*\*|__)?)/;

function cleanInlineText(raw: string): string {
  return raw
    .replace(/^\s*(?:#{1,6}\s*|>\s*|[-*+•]\s+|\d+[.)]\s+)+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`+|~~)/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|$|[.,;:!?)])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function parseTicketPopoutParts(description: string): { now: string | null; left: string[] } {
  const normalized = description.replace(/\r\n/g, "\n");
  const brief = ticketBrief(normalized);
  if (!brief) return { now: null, left: [] };
  // If there is no Left section and the lines immediately under Now contain a
  // markdown bullet list (e.g. mixed freeform markdown), fall back to the
  // full TaskDescription renderer so lists and raw text stay intact.
  if (brief.left.length === 0) {
    const lines = normalized.split("\n");
    const nowAt = lines.findIndex((line) => NOW_HEADER_RE.test(line));
    if (nowAt >= 0) {
      for (const line of lines.slice(nowAt + 1)) {
        if (!line.trim() || SECTION_HEAD_RE.test(line)) break;
        if (/^\s*(?:[-*+•]|\d+[.)])\s+/.test(line)) {
          return { now: null, left: [] };
        }
      }
    }
  }
  const now = brief.now ? cleanInlineText(brief.now) : null;
  const left = brief.left.map(cleanInlineText).filter(Boolean);
  return { now: now || null, left };
}

function cleanUpdateBody(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => cleanInlineText(line).replace(DATE_STAMP_RE, "").trim())
    .filter(Boolean)
    .join(" · ");
}

function TicketLatestUpdate({ task }: { task: PersistedActionItem }) {
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const direct = task.latestUpdate && !task.latestUpdate.auto ? task.latestUpdate : null;
  const shouldFetchManual = !direct && Boolean(task.latestUpdate?.auto) && (task.updateCount ?? 0) > 1;
  const listUpdates = runtime?.actionItems?.listUpdates;
  const cacheKey =
    shouldFetchManual && visit !== null && typeof listUpdates === "function"
      ? `ref:task-latest-update:${visit}:${task.id}:${task.updatedAt}:${task.updateCount ?? 0}`
      : null;
  const fetchedState = useReferenceData<ActionItemLatestUpdate | null>(
    cacheKey,
    async () => {
      if (typeof listUpdates !== "function") return { status: "unavailable" };
      try {
        const result = await listUpdates(task.id);
        const manual = result.updates.find((entry) => !entry.auto) ?? null;
        return {
          status: "ready",
          data: manual
            ? {
                id: manual.id,
                kind: manual.kind,
                body: manual.body,
                author: manual.author,
                auto: manual.auto,
                createdAt: manual.createdAt,
              }
            : null,
        };
      } catch {
        return { status: "unavailable" };
      }
    },
    { priority: "high" },
  );

  const ownerDisplay = useTicketOwnerDisplay();
  const rawLatest = direct ?? (fetchedState?.status === "ready" ? fetchedState.data : null);
  const latest = rawLatest && !isLegacyCliDuplicateNote(rawLatest) ? rawLatest : null;
  if (!latest) return <div className="lens-peek-updated">Updated {formatRelativeTime(task.updatedAt)}</div>;
  const formatted = formatUpdateSummary(
    latest.kind,
    latest.body,
    (id) => ownerDisplay(task.egregoreProjectId ?? null, id),
    { egregoreProjectId: task.egregoreProjectId ?? "" },
  );
  const body = cleanUpdateBody(formatted.text);
  if (!body) return null;
  const spec = updateKindSpec(latest.kind);
  const Icon = spec.Icon;
  const author = formatActorDisplay(latest.author, (id) => ownerDisplay(task.egregoreProjectId ?? null, id)).name;

  return (
    <div className="lens-peek-latest">
      <span
        className={cn("lens-upd-mark lens-upd-mark-mini", spec.className)}
        title={spec.label}
        aria-label={spec.label}
      >
        <Icon aria-hidden="true" className="lens-upd-icon" />
      </span>
      <div className="lens-peek-latest-txt">
        <div className="lens-peek-update-caption">Latest update · {formatRelativeTime(latest.createdAt)}</div>
        {author ? <><b>{author}</b> </> : null}
        {body}
      </div>

    </div>
  );
}

function TicketPeek({ alias, ...props }: CardProps & { alias: string }) {
  const phone = usePhoneLayout();
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const state = useAliasData(alias, "task");
  if (!state || state.status === "loading") {
    const warmTask = findAuthoritativeActionBoardItemByRef(alias, visit);
    if (!warmTask) return <Loading />;
    return (
      <ProjectThemeScope projectId={warmTask.ref === alias ? warmTask.egregoreProjectId : null} tab="board">
        {phone ? <PhoneTicket {...props} alias={alias} task={warmTask} /> : <TicketBody {...props} alias={alias} task={warmTask} />}
      </ProjectThemeScope>
    );
  }
  if (state.status === "missing") {
    return (
      <Missing
        {...props}
        hideExpand
        showClose
        lead={<TicketMark status={null} />}
        title={alias}
        note={`No ticket ${alias} on this board now.`}
      />
    );
  }
  if (state.status !== "ready" || state.data.kind !== "task") {
    return <Plain {...props} lead={<TicketMark status={null} />} title={alias} />;
  }
  const task = state.data.task;
  return (
    <ProjectThemeScope projectId={task.ref === alias ? task.egregoreProjectId : null} tab="board">
      {phone ? <PhoneTicket {...props} alias={alias} task={task} /> : <TicketBody {...props} alias={alias} task={task} />}
    </ProjectThemeScope>
  );
}

function PhoneTicket({ alias, task, ...props }: CardProps & { alias: string; task: PersistedActionItem }) {
  const go = props.actions.openMain ?? props.actions.open;
  return <PeekShell head={
    <div className="lens-peek-v2-header">
      <PeekScene kind="ticket" />
      <div className="lens-peek-v2-bar">
        <TicketMark status={task.status} scope={task.egregoreProjectId ?? ""} /> Ticket
        <CopyPeekRef key={task.id} inline value={task.ref || alias} />
      </div>
      <div className="lens-peek-title lens-peek-title-clamp">{task.title}</div>
      <div className="lens-peek-meta">
        <span className={`lens-peek-state ${STAGE_CLASS[ticketStage(task)] ?? ""}`}>{ticketStatusLabel(task)}</span>
      </div>
    </div>
  } foot={go && <button type="button" className="lens-phone-sheet-primary"
    onClick={() => { props.onClose?.(); go(); }}>Open ticket</button>}>
    {task.description?.trim() && <p className="lens-peek-note">{descriptionPreviewText(task.description.slice(0, 800)).slice(0, 400)}</p>}
  </PeekShell>;
}

const TICKET_PARTS = namedParts("Scene", "Mark", "CopyRef", "Tools", "StageLabel", "Owner", "Priority", "Description", "LatestUpdate", "Closing", "Comments", "Actions");
const TICKET_COMPONENTS = { ...TICKET_PARTS, PeekHead, PeekBody, PeekFoot: PeekBase };
export type TicketPeekOffer = typeof TICKET_COMPONENTS;
export type TicketPeekView = Readonly<{
  ticket: Readonly<{ id: string; ref: string; title: string; /** As in a picture of a stage. */ stage: string; stageLabel: string; priority: string | null; project: string | null; due: string | null }>;
  expanded: boolean;
  open(): void;
}>;

function TicketBody({ alias, task, ...props }: CardProps & { alias: string; task: PersistedActionItem }) {
  const scope = task.egregoreProjectId ?? "";
  const stage = ticketStage(task);
  const closed = stage === "done" || stage === "cancelled";
  const owner = task.assignee?.id?.trim() ?? "";
  // the owner reads by name through the one owner resolver; an unknown agent's id only on hover.
  const shownOwner = useTicketOwnerDisplay()(scope || null, owner);
  const priority = task.priority && task.priority !== "none" ? task.priority : null;
  const description = typeof task.description === "string" ? task.description : "";
  const parts = !closed && description.trim() ? parseTicketPopoutParts(description) : { now: null, left: [] };
  const hasParts = Boolean(parts.now || parts.left.length > 0);
  const visibleLeft = props.expanded ? parts.left : parts.left.slice(0, LEFT_COMPACT_LIMIT);
  const overflowLeft = props.expanded ? 0 : Math.max(0, parts.left.length - LEFT_COMPACT_LIMIT);
  const showDesc = closed
    ? props.expanded && Boolean(description.trim())
    : hasParts || Boolean(description.trim());

  const setPeekKeepOpen = usePeekKeepOpen();
  const [closeOpen, setCloseOpen] = useState(false);
  const closeTriggerRef = useRef<HTMLButtonElement>(null);
  const updateTicket = useActionBoardTicketUpdater();
  const closeAction = useTicketCloseAction({
    ticket: task,
    performUpdate: updateTicket,
    onCommitted: (saved) => {
      refreshReferenceData(aliasKey(alias), { kind: "task", task: saved });
      if (saved.ref && saved.ref !== alias) {
        refreshReferenceData(aliasKey(saved.ref), { kind: "task", task: saved });
      }
    },
  });

  useEffect(() => {
    setCloseOpen(false);
  }, [task.id, closed]);

  useEffect(() => {
    setPeekKeepOpen(closeOpen);
    return () => setPeekKeepOpen(false);
  }, [closeOpen, setPeekKeepOpen]);

  const cancelCloseForm = useCallback(() => {
    if (closeAction.busy) return false;
    closeAction.clearFeedback();
    setCloseOpen(false);
    closeTriggerRef.current?.focus({ preventScroll: true });
    return true;
  }, [closeAction]);

  useCancelPeekAction(cancelCloseForm);

  const closePanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (closeOpen) revealInPeek(closePanel.current);
  }, [closeOpen]);

  const closeControl = closeAction.available ? (
    closed ? (
      <button
        type="button"
        className="lens-peek-ticket-close-btn"
        aria-label="Reopen ticket"
        title="Reopen ticket"
        disabled={closeAction.busy}
        onClick={() => void closeAction.reopenTicket()}
      >
        <RotateCcw aria-hidden="true" />
        <span>{closeAction.busy ? "Reopening…" : "Reopen"}</span>
      </button>
    ) : (
      <button
        ref={closeTriggerRef}
        type="button"
        className="lens-peek-ticket-close-btn"
        aria-label="Close ticket"
        title="Close or abandon ticket"
        aria-expanded={closeOpen}
        disabled={closeAction.busy}
        onClick={() => {
          closeAction.clearFeedback();
          setCloseOpen((open) => !open);
        }}
      >
        <CheckCircle2 aria-hidden="true" />
        <span>Close</span>
      </button>
    )
  ) : null;
  const drawn: Record<keyof typeof TICKET_PARTS, ReactNode> = {
    Scene: <PeekScene kind="ticket" />,
    Mark: <TicketMark status={task.status} scope={scope} />,
    CopyRef: <CopyPeekRef key={task.id} inline value={task.ref || alias} />,
    Tools: <PeekHeaderTools {...props} primaryAction={props.actions.openMain ? (
          <button
            type="button"
            className="lens-peek-action" aria-label="Open" title="Open"
            onClick={() => {
              props.onClose?.();
              props.actions.openMain?.();
            }}
          >
            <SquareArrowOutUpRight aria-hidden="true" />
          </button>
        ) : null} />,
    StageLabel: <span className={`lens-peek-state ${STAGE_CLASS[stage] ?? ""}`}>{ticketStatusLabel(task)}</span>,
    Owner: <>
      <TicketOwnerNamesSource projectIds={[scope]} />
      {owner && shownOwner.unknown ? (
          <span className="lens-peek-owner-unknown" title={shownOwner.title}>{shownOwner.name}</span>
        ) : owner ? (
          <PersonChip name={shownOwner.name} projectId={scope} agent={task.assignee.type === "profile"} />
        ) : (
          <span>Unassigned</span>
        )}
    </>,
    Priority: priority ? (
          <span className="lens-peek-prio" data-priority={priority}>
            <PriorityGlyph priority={priority} />
            <span>{PRIORITY_LABEL[priority]}</span>
          </span>
        ) : null,
    Description: showDesc ? (
        <div className="lens-peek-desc" data-full={props.expanded ? "true" : "false"} data-structured={hasParts ? "true" : undefined}>
          {hasParts ? (
            <div className="lens-peek-parts">
              {parts.now ? (
                <div className="lens-peek-part">
                  <span className="lens-peek-part-label">Now</span>
                  <p>{parts.now}</p>
                </div>
              ) : null}
              {visibleLeft.length > 0 ? (
                <div className="lens-peek-part">
                  <span className="lens-peek-part-label">Left</span>
                  <ul>
                    {visibleLeft.map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                    {overflowLeft > 0 ? (
                      <li className="lens-peek-part-more">and {overflowLeft} more</li>
                    ) : null}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : (
            <ProjectReferenceScope projectId={task.egregoreProjectId || null}>
              <TaskDescription text={task.description} />
            </ProjectReferenceScope>
          )}
        </div>
      ) : null,
    LatestUpdate: <TicketLatestUpdate task={task} />,
    Closing: <>
      {closeOpen && !closed ? (
        <div ref={closePanel}>
        <TicketClosePanel
          compact
          ticketLabel={task.ref ? `${task.ref} · ${task.title}` : task.title}
          owner={closeAction.owner}
          busy={closeAction.busy}
          error={closeAction.error}
          doneBlocked={closeAction.doneBlocked}
          onSubmit={async (outcome, note) => {
            const result = await closeAction.closeTicket(outcome, note);
            if (result.ok) setCloseOpen(false);
          }}
          onCancel={() => {
            closeAction.clearFeedback();
            setCloseOpen(false);
            closeTriggerRef.current?.focus({ preventScroll: true });
          }}
        />
        </div>
      ) : null}
      {!closeOpen && closeAction.error ? (
        <p className="lens-ticket-close-error lens-peek-note" role="alert">
          {closeAction.error}
        </p>
      ) : null}
      <TicketCloseNoticeBanner
        compact
        notice={closeAction.notice}
        retrying={closeAction.retryingNotify}
        onRetry={closeAction.retryNotify}
        onDismiss={closeAction.clearFeedback}
      />
    </>,
    Comments: null,
    Actions: null,
  };
  const head = (
    <div className="lens-peek-v2-header">
      {drawn.Scene}
      <div className="lens-peek-v2-bar">
        {drawn.Mark} Ticket
        {drawn.CopyRef}
        {drawn.Tools}
      </div>
      <div className={props.expanded ? "lens-peek-title" : "lens-peek-title lens-peek-title-clamp"}>
        {task.title}
      </div>
      <div className="lens-peek-meta">
        {drawn.StageLabel}
        {drawn.Owner}
        {drawn.Priority}
        {task.project ? <span>{task.project}</span> : null}
        {task.dueDate?.trim() ? (
          <span className="lens-peek-due">{`due ${task.dueDate.trim()}`}</span>
        ) : null}
      </div>
    </div>
  );

  // Quick actions sit in the fixed foot (A-107), not the scrolling middle.
  const quickActions = props.actions.openRail ? (
    <div className="lens-ticket-peek-links" data-testid="ticket-peek-actions">
      <button
        type="button"
        className="lens-peek-action" aria-label="Open in rail" title="Open in rail"
        onClick={() => {
          props.onClose?.();
          props.actions.openRail?.();
        }}
      >
        <PanelRight aria-hidden="true" />
      </button>
    </div>
  ) : null;

  return (
    <PeekDiscussion
      key={task.id}
      subject={{ kind: "task", taskId: task.id, alias: task.ref || alias, title: task.title }}
      taskOwner={{ projectId: scope || null, assigneeId: owner || null }}
      alias={task.ref || alias}
      renderFooter={toggle => <Foot {...props} hideExpand controls={<>
        {toggle}
        {quickActions}
        {closeControl}
      </>} />}
      layout={(panel, footer) => (
        <ThemeView place="peek.ticket" components={TICKET_COMPONENTS} parts={{ ...drawn, Comments: panel, Actions: footer }}
          given={{
            ticket: { id: task.id, ref: task.ref || alias, title: task.title, stage, stageLabel: ticketStatusLabel(task), priority, project: task.project || null, due: task.dueDate?.trim() || null },
            expanded: props.expanded,
            open: () => { props.onClose?.(); (props.actions.openMain ?? props.actions.open)?.(); },
          }}
          frame={(view) => <PeekFrame>{view}</PeekFrame>}>
          <PeekShell head={head} foot={footer}>{drawn.Description}{drawn.LatestUpdate}{drawn.Closing}{panel}</PeekShell>
        </ThemeView>
      )}
    />
  );
}

// ---- decision --------------------------------------------------------------

function DecisionPeek({ alias, ...props }: CardProps & { alias: string }) {
  const state = useAliasData(alias, "decision");
  if (!state || state.status === "loading") return <Loading />;
  if (state.status === "missing") {
    return <Missing {...props} lead={<DecisionMark state={null} />} title={alias} note={`No decision ${alias} on this board now.`} />;
  }
  if (state.status !== "ready" || state.data.kind !== "decision") return <Plain {...props} lead={<DecisionMark state={null} />} title={alias} />;
  return (
    <ProjectThemeScope projectId={state.data.decision.project_id}>
      <DecisionBody {...props} decision={state.data.decision} />
    </ProjectThemeScope>
  );
}

function DecisionBody({ decision, ...props }: CardProps & { decision: ActionDecision }) {
  return (
    <PeekDiscussion key={decision.id} decisionAsker={decision.asker ?? null} subject={{ kind: "decision", decisionId: decision.id, alias: decision.ref,
      projectId: decision.project_id, title: decision.title }}
      alias={decision.ref} renderFooter={toggle => <Foot {...props} hideExpand controls={<><DecisionReopen decision={decision} />{toggle}<CopyPeekRef value={decision.ref} /></>} />}
      layout={(panel, footer) => <DecisionRows decision={decision} interactive tools={<PeekHeaderTools {...props} />}
        frame={(head, parts, rest) => <PeekPlace place="peek.decision" title={decision.title} parts={parts} head={head} foot={footer}>{rest}{panel}</PeekPlace>} />} />
  );
}

/** A decision's recorded state in the reference overlay: the peek's rows, no foot. */
export function DecisionSummary({ decision }: { decision: ActionDecision }) {
  return <div className="lens-refoverlay-summary"><DecisionRows decision={decision} /></div>;
}

function DecisionRows({ decision, interactive = false, frame, tools }: {
  tools?: JSX.Element;
  decision: ActionDecision;
  interactive?: boolean;
  /** In a peek: the header row, then the context and options for the scrolling middle. */
  frame?: (head: JSX.Element, parts: PeekParts, rest: JSX.Element) => JSX.Element;
}) {
  const projectName = useReferenceProjectName(interactive ? decision.project_id : null);
  const ownerDisplay = useTicketOwnerDisplay();
  const { state, answer } = decision;
  const stateLabel =
    state === "decided" ? <span className="lens-peek-state lens-peek-st-done">Decided</span>
      : state === "withdrawn" ? <span className="lens-peek-state lens-peek-st-cancel">Withdrawn</span>
        : <span className="lens-peek-state lens-peek-st-wait">Waiting for you</span>;
  let body: JSX.Element;
  if (interactive) {
    body = <DecisionPeekOptions key={decision.id} decision={decision} />;
  } else if (state === "decided" && answer) {
    // The local user answered: "you" (as the mock-up draws it); an agent: its name.
    const who = answer.by?.type === "user" ? "you" : answer.by?.label?.trim() ?? "";
    body = (
      <>
        <div className="lens-peek-answer">
          <Check aria-hidden="true" strokeWidth={2} />
          <span>{answer.option_label || answer.text || answer.option_key || "Answered"}</span>
          {who ? <PersonChip name={who} projectId={decision.project_id} agent={answer.by?.type === "agent"} /> : null}
        </div>
        {answer.note?.trim() ? <div className="lens-peek-note">“{answer.note.trim()}”</div> : null}
      </>
    );
  } else if (state === "withdrawn") {
    body = (
      <div className="lens-peek-answer" data-quiet="true">
        <span>No answer; {decision.options.length} {decision.options.length === 1 ? "option was" : "options were"} offered</span>
      </div>
    );
  } else {
    const suggested = decision.options.find((option) => option.key === decision.recommended_key);
    const askerInfo = humanDecisionAskerLabel({
      askedBy: decision.asked_by,
      asker: decision.asker,
    }, (id) => ownerDisplay(decision.project_id, id));
    const asker = askerInfo.label;
    body = (
      <div className="lens-peek-answer">
        <span className="lens-peek-keys" aria-label={`${decision.options.length} options`}>
          {decision.options.map((option) => (
            <i key={option.key} data-suggested={option.key === decision.recommended_key ? "true" : "false"}>{option.key}</i>
          ))}
        </span>
        {suggested ? (
          <span className="lens-peek-suggest">
            {asker ? <><PersonChip name={asker} projectId={decision.project_id} agent={askerInfo.isAgent} /> suggests </> : "Suggested: "}
            <b>{suggested.label}</b>
          </span>
        ) : <span className="lens-peek-suggest">{decision.options.length} options</span>}
      </div>
    );
  }
  const headAsker = humanDecisionAskerLabel({
    askedBy: decision.asked_by,
    asker: decision.asker,
  }, (id) => ownerDisplay(decision.project_id, id));
  const context = decision.context.trim()
    ? <div className="lens-peek-text" data-lines="3"><ReferenceText text={decision.context.trim()} projectId={decision.project_id} /></div>
    : null;
  if (frame) {
    const parts: PeekParts = {
      Mark: <DecisionMark state={state} />,
      Label: <> Decision
          <span className="lens-peek-scope">{decision.ref}</span></>,
      Title: <div className="lens-peek-title lens-peek-title-clamp">{decision.title}</div>,
      Facts: <div className="lens-peek-meta">
        {headAsker.label && <PersonChip name={headAsker.label} projectId={decision.project_id} agent={headAsker.isAgent} />}
        {projectName && <span>{projectName}</span>}
        <span>{formatRelativeTime(decision.decided_at ?? decision.created_at)}</span>
        {stateLabel}
      </div>,
      Tools: tools,
    };
    const header = (
      <div className="lens-peek-v2-header">
        <PeekScene kind="decision" />
        <div className="lens-peek-v2-bar">
          {parts.Mark}{parts.Label}
          {parts.Tools}
        </div>
        {parts.Facts}
        {parts.Title}
      </div>
    );
    return frame(header, parts, <>{context && <div className="lens-peek-row-cont">{context}</div>}{body}</>);
  }
  const head = (
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="decision"><DecisionMark state={state} /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-scope">{decision.ref}</span>
            {stateLabel}
            <span className="lens-peek-when">{formatRelativeTime(decision.decided_at ?? decision.created_at)}</span>
          </div>
          <div className="lens-peek-title">{decision.title}</div>
          {context}
        </div>
      </div>
  );
  return <>{head}{body}</>;
}

// ---- file ------------------------------------------------------------------

const FILE_LANGUAGE_BY_EXT: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  rs: "Rust",
  go: "Go",
  css: "CSS",
  scss: "SCSS",
  html: "HTML",
  htm: "HTML",
  json: "JSON",
  md: "Markdown",
  mdx: "MDX",
  yml: "YAML",
  yaml: "YAML",
  toml: "TOML",
  sql: "SQL",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  svg: "SVG",
  png: "PNG image",
  jpg: "JPEG image",
  jpeg: "JPEG image",
  webp: "WebP image",
  pdf: "PDF",
};

function fileLanguageLabel(path: string, isFolder: boolean): string | null {
  if (isFolder) return "Folder";
  const base = fileNameOf(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return FILE_LANGUAGE_BY_EXT[ext] ?? ext.toUpperCase();
}

function sizeText(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number") return null;
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function FilePeekCard({
  path,
  line,
  projectId,
  pending = false,
  unavailable = false,
  ...props
}: CardProps & {
  path: string;
  line?: number;
  projectId: string | null;
  pending?: boolean;
  unavailable?: boolean;
}) {
  // A permission or a user gesture belongs to this visit, even for a small text preview.
  // Safe automatic previews (expanded === false) paint from a bounded per-(runtime, visit, project)
  // cache and refresh in the background; explicit Expand reads never read or write the cache.
  const phone = usePhoneLayout();
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const { expanded } = props;
  const cachedAuto = !pending && !unavailable && !expanded
    ? readFilePeekCache(runtime, visit, projectId, path, line)
    : null;
  const [reply, setReply] = useState<{
    path: string;
    line: number | undefined;
    projectId: string | null;
    expanded: boolean;
    state: ReferenceDataState<FilePeek>;
  } | null>(
    () => (cachedAuto ? { path, line, projectId, expanded: false, state: cachedAuto.state } : null),
  );
  const [copiedPath, setCopiedPath] = useState(false);
  const target = useRef<string | null>(cachedAuto?.canonical ?? null);
  useEffect(() => {
    const freshAuto = !pending && !unavailable && !expanded
      ? readFilePeekCache(runtime, visit, projectId, path, line)
      : null;
    target.current = freshAuto?.canonical ?? null;
    setReply(freshAuto ? { path, line, projectId, expanded: false, state: freshAuto.state } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, line, projectId]);
  useEffect(() => {
    if (pending || unavailable) return;
    const controller = new AbortController();
    // Automatic refreshes resolve the current canonical target on disk so a path
    // updated between hovers refreshes cleanly; explicit Expand stays pinned to
    // the exact canonical target already shown in this visit.
    const loaderTarget = expanded ? target : { current: null as string | null };
    void filePeekLoader(path, line, projectId, expanded, loaderTarget, runtime)(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!expanded) {
        if (loaderTarget.current) target.current = loaderTarget.current;
        writeFilePeekCache(runtime, visit, projectId, path, line, result, loaderTarget.current);
      }
      setReply({ path, line, projectId, expanded, state: result });
    });
    return () => controller.abort();
  }, [path, line, projectId, expanded, pending, unavailable, runtime, visit]);
  const name = fileNameOf(path);
  const folder = insideOf(folderOf(path) ?? "/");
  if (pending) return <Loading />;
  if (unavailable) {
    return (
      <UnavailableFile
        name={name}
        folder={folder}
        line={line}
        state="File unavailable"
        note="Could not verify this file path right now."
      />
    );
  }
  const currentReply =
    reply && reply.path === path && reply.line === line && reply.projectId === projectId
      ? reply
      : null;
  // Never keep an explicit expanded preview on screen after Collapse.
  const state = !expanded && currentReply?.expanded
    ? cachedAuto?.state
    : (currentReply?.state ?? cachedAuto?.state);
  if (!state || state.status === "loading") return <Loading />;
  if (state.status === "missing") {
    return <UnavailableFile name={name} folder={folder} line={line} state="Not found" note="No file at this path now." />;
  }
  const data = state.status === "ready" ? state.data : null;
  const type = data?.type === "folder" ? "folder" : fileMarkType(path);
  const size = data && data.type !== "folder" ? sizeText(data.size) : null;
  const language = fileLanguageLabel(path, data?.type === "folder");
  const canOpenExternal = Boolean(runtime?.workspace?.openDefaultApplication);
  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(path).then(() => {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1400);
    }).catch(() => {});
  };
  const handleOpenExternal = () => {
    if (!runtime?.workspace?.openDefaultApplication) return;
    void runtime.workspace.openDefaultApplication(path).catch((error) => {
      const message = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : "Could not open the file in its default application.";
      toast({ kind: "error", message });
    });
  };
  // Open in app, Open external and Copy path stay in the fixed foot (A-107).
  const fileActions = (
    <div className="lens-peek-quick-actions lens-peek-file-actions" data-testid="file-peek-actions">
      {props.actions.open ? (
        <button
          type="button"
          className="lens-peek-btn lens-peek-btn-primary"
          onClick={() => {
            props.onClose?.();
            props.actions.open?.();
          }}
        >
          {data?.type === "folder" ? "Open folder" : phone ? "Open file" : "Open in app"}
        </button>
      ) : null}
      {!phone && canOpenExternal ? (
        <button
          type="button"
          className="lens-peek-btn"
          aria-label="Open external" title="Open external"
          onClick={handleOpenExternal}
        >
          <ExternalLink aria-hidden="true" />
        </button>
      ) : null}
      {!phone && <button
        type="button"
        className="lens-peek-btn"
        aria-label={copiedPath ? "Copied" : "Copy path"} title={copiedPath ? "Copied" : "Copy path"}
        onClick={handleCopyPath}
      >
        <CopySign copied={copiedPath} />
      </button>}
    </div>
  );
  // Only automatic previews prove the path belongs to the captured project.
  // Explicit expansion also admits files outside linked folders.
  const verifiedProject = !expanded && !currentReply?.expanded && (data?.type === "text" || data?.type === "image")
    ? projectId : null;
  const parts: PeekParts = {
    Mark: <FileMark type={type} />,
    Label: <>
      <span className="lens-file-peek-kind" data-testid="file-peek-meta">{language ?? "File"}</span>
      {!phone && size ? <span className="lens-peek-scope">{size}</span> : null}
    </>,
    Title: <div className="lens-peek-title" title={name}>{name}{line ? <span>:{line}</span> : null}</div>,
    Facts: <div className="lens-peek-path" title={path}><bdi>{folder}</bdi></div>,
    Tools: <PeekHeaderTools {...props} />,
  };
  return (
    <ProjectThemeScope projectId={verifiedProject} tab="nerve">
      <PeekPlace place="peek.file" title={name} parts={parts} className="lens-file-peek" nothing={data && currentReply?.expanded === expanded && nothingIn(data, expanded)} head={
        <div className="lens-peek-v2-header">
          <div className="lens-peek-v2-bar">
            {parts.Mark}
            {parts.Label}
            {parts.Tools}
          </div>
          {parts.Title}
          {parts.Facts}
        </div>
      } foot={<>{fileActions}{!phone && props.actions.conversation && <Foot {...props} hideExpand actions={{ ...props.actions, open: undefined }} />}</>}>
        {currentReply?.expanded !== expanded ? <Loading /> : data
          ? <FileBody data={data} path={path} line={line} />
          : <div className="lens-peek-note">Preview unavailable.</div>}
      </PeekPlace>
    </ProjectThemeScope>
  );
}

/** A name in the code: the lines where it is defined. */
function SymbolPeek({ symbol, projectId, ...props }: Omit<CardProps, "target"> & { symbol: SymbolLinkTarget; projectId: string | null }) {
  const state = useSymbolData(symbol, projectId, { priority: "high" });
  const visit = lensRuntimeVisitFor(useLensRuntimeOptional());
  // The name can lead to another file while its card is open: that one is asked for anew.
  const [granted, setGranted] = useState<string | null>(null);
  if (!state || state.status === "loading") return <Loading />;
  if (state.status !== "ready") {
    return <Missing {...props} actions={{}} hideExpand lead={<SymbolMark />} title={symbol.name} note="It is in none of the folders linked to this project." />;
  }
  const { path, line } = state.data;
  const place = JSON.stringify([visit, projectId, path, line]);
  const expanded = props.expanded && granted === place;
  const onExpand = () => {
    setGranted(expanded ? null : place);
    if (expanded || !props.expanded) props.onExpand();
  };
  return <FilePeekCard key={place} {...props} expanded={expanded} onExpand={onExpand} target={{ kind: "file", path, line, projectId }} path={path} line={line} projectId={projectId} />;
}

/** An unavailable file's peek: its name and folder, why, and a foot that offers nothing. */
function UnavailableFile({ name, folder, line, state, note }: { name: string; folder: string; line?: number; state: string; note: string }) {
  return (
    <PeekShell head={
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="missing"><FileMark type="missing" /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who">{name}</span>
            {line ? <span className="lens-peek-scope">:{line}</span> : null}
            <span className="lens-peek-state lens-peek-st-blocked">{state}</span>
          </div>
          <div className="lens-peek-path" title={`${folder}${name}`}><bdi>{folder}</bdi></div>
        </div>
      </div>
    } foot={<UnavailableFoot text="File unavailable" />}>
      <div className="lens-peek-note">{note}</div>
    </PeekShell>
  );
}

/** Why a file shows none of what is in it. */
function nothingIn(data: FilePeek, expanded: boolean): string | null {
  switch (data.type) {
    case "folder": return "A folder. Open it to see what is in it.";
    case "metadata": return expanded ? "What is in it cannot be shown here." : "Expand to see what is in it.";
    case "image": return data.src ? null : "The picture cannot be shown here.";
    case "text": return data.empty && !data.binary ? "The file is empty." : null;
  }
}

function FileBody({ data, path, line }: { data: FilePeek; path: string; line?: number }) {
  if (data.type === "metadata") return null;
  if (data.type === "folder") return null;
  if (data.type === "image") {
    return data.src ? <img className="lens-peek-thumb" src={data.src} alt="" /> : null;
  }
  if (data.binary) return <div className="lens-peek-note">A binary file.</div>;
  if (data.empty) return null;
  if (TEXT_DOC.test(path) && !line) {
    return (
      <div className="lens-peek-md">
        {data.lines.map((text, index) => (
          <span key={index}>
            {index ? "\n" : null}
            {/^#{1,6}\s/.test(text) ? <b>{text.replace(/^#{1,6}\s+/, "")}</b> : text}
          </span>
        ))}
      </div>
    );
  }
  return (
    <div className="lens-peek-code" aria-label={`Lines ${data.start} to ${data.start + data.lines.length - 1}`}>
      {data.lines.map((text, index) => (
        <div key={index} className="lens-peek-code-line" data-hit={line && data.start + index === line ? "true" : "false"}>
          <i>{data.start + index}</i>
          <span>{text}</span>
        </div>
      ))}
    </div>
  );
}

const TEXT_DOC = /\.(md|mdx|txt|rst|adoc)$/i;

// ---- agents, channels, messages (a plugin kind's own peek) -------------------

function clock(when: number | null | undefined): string {
  if (!when) return "";
  const ms = when < 1e12 ? when * 1000 : when;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  if (Date.now() - ms > 24 * 60 * 60 * 1000) return formatRelativeTime(ms);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function firstLines(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 400);
}

function MessageRow({
  message,
  scope,
  referenceScope,
  expanded,
}: {
  message: ReferencePeekMessage;
  scope?: string;
  referenceScope?: ReferenceScopeValue | null;
  expanded: boolean;
}) {
  return (
    <div className="lens-peek-row">
      <span className="lens-peek-lead" data-lead="avatar"><Identicon seed={message.from} /></span>
      <div className="lens-peek-main">
        <div className="lens-peek-l1">
          <span className="lens-peek-who" data-quiet="true">{message.from}</span>
          {scope ? <span className="lens-peek-scope">{scope}</span> : null}
          <span className="lens-peek-when">{clock(message.when)}</span>
        </div>
        <div className="lens-peek-text">
          <PeekMessageBody
            content={message.text}
            scope={referenceScope}
            compact={!expanded}
            showCopy={expanded}
            alreadyDecoded={message.decoded === true}
          />
        </div>
      </div>
    </div>
  );
}

const PRESENCE: Record<string, { label: string; tone: string }> = {
  online: { label: "Online", tone: "lens-peek-st-done" },
  active: { label: "Online", tone: "lens-peek-st-done" },
  idle: { label: "Idle", tone: "lens-peek-st-todo" },
  busy: { label: "Busy", tone: "lens-peek-st-wait" },
  working: { label: "Busy", tone: "lens-peek-st-wait" },
  "waiting on you": { label: "Waiting on you", tone: "lens-peek-st-wait" },
  away: { label: "Away", tone: "lens-peek-st-cancel" },
  offline: { label: "Offline", tone: "lens-peek-st-cancel" },
};

function AgentPresence({ state }: { state?: string | null }) {
  if (!state) return null;
  const presence = PRESENCE[state.toLowerCase()] ?? { label: state, tone: "lens-peek-st-todo" };
  return <span className={`lens-peek-state ${presence.tone}`}>
    {presence.label === "Waiting on you" && <MessageSquareWarning aria-hidden="true" />}
    {presence.label}
  </span>;
}

function ScopedPeek(props: CardProps) {
  const target = props.target as Extract<PeekTarget, { kind: "scoped" }>;
  const currentKey = () => scopedPeekKey(target.reference.kind, target.entry);
  const key = useSyncExternalStore(subscribeScopedReferences, currentKey, currentKey);
  const state = useReferenceData<ReferencePeekData>(
    key,
    scopedPeekLoader(target.reference, target.entry, target.scope),
    { abortOnRelease: true, ttlMs: 15_000 },
  );
  const name = target.reference.value;
  const lead = target.style === "agent" ? <AgentMark name={name} /> : target.style === "channel" ? <ChannelMark /> : <MessageMark />;
  if (target.style === "channel" && (state?.status !== "ready" || state.data.type !== "channel"
    || state.data.name !== name || state.data.members == null)) return null;
  if (!state || state.status === "loading") return <Loading />;
  if (state.status !== "ready") return <Plain {...props} open={target.style === "agent" ? props.actions.open : undefined} lead={lead} title={target.style === "link" ? target.entry.label : name} />;
  const data = state.data;
  if (data.type === "agent") {
    const presence = target.state ?? data.state;
    const waiting = presence?.toLowerCase() === "waiting on you";
    return (
      <PeekShell head={
        <div className="lens-peek-row">
          <button type="button" className="lens-peek-lead lens-agent-lane-trigger" data-lead="avatar" data-waiting={waiting || undefined} aria-label={`Open ${name}’s lane`} onClick={props.actions.open}><Identicon seed={data.name} /></button>
          <div className="lens-peek-main">
            <div className="lens-peek-l1">
              <button type="button" className="lens-peek-who lens-agent-lane-trigger" onClick={props.actions.open}>{data.name}</button>
              <HarnessIcon harness={data.harness} />
              <AgentPresence state={presence} />
            </div>
            {data.work ? null : <div className="lens-peek-snip">Idle</div>}
          </div>
        </div>
      } foot={<Foot {...props} />}>
        {data.work ? (
          <div className="lens-peek-row-cont"><div className="lens-peek-meta"><span className="lens-peek-text"><ReferenceText text={props.expanded ? data.work : firstLines(data.work)} /></span></div></div>
        ) : null}
      </PeekShell>
    );
  }
  if (data.type === "channel") {
    const visibleMessages = data.messages.flatMap((message) => {
      const decoded = message.decoded ? message.text : decodePeekMessageText(message.text);
      if (!decoded || !decoded.trim()) return [];
      return decoded === message.text && message.decoded
        ? [message]
        : [{ ...message, text: decoded, decoded: true }];
    });
    const last = visibleMessages[visibleMessages.length - 1];
    const senders = [...new Set(visibleMessages.map((message) => message.from))];
    const card = (
      <PeekShell className="lens-channel-peek" head={
        <div className="lens-peek-row">
          <Picture kind="peek" name="channel" className="lens-peek-wave"><WaveLines className="lens-peek-wave" /></Picture>
          <span className="lens-peek-lead" data-lead="channel"><ChannelMark /></span>
          <div className="lens-peek-main">
            <div className="lens-peek-l1">
              <span className="lens-peek-who">{data.name}</span>
              <span className="lens-peek-scope">channel</span>
              {last ? <span className="lens-peek-when">{clock(last.when)}</span> : null}
            </div>
            {senders.length || data.members != null ? (
              <div className="lens-peek-meta">
                {senders.length ? <span className="lens-peek-stack" aria-hidden="true">{senders.map((who) => <Identicon key={who} seed={who} />)}</span> : null}
                {data.members != null ? <span>{data.members} {data.members === 1 ? "member" : "members"}</span> : null}
              </div>
            ) : null}
          </div>
        </div>
      } foot={<Foot {...props} />}>
        {visibleMessages.length ? (
          <div className="lens-peek-msgs">
            {visibleMessages.map((message, index) => (
              <MessageRow expanded={props.expanded} key={index} message={message} referenceScope={target.scope} />
            ))}
          </div>
        ) : <div className="lens-peek-note">No messages yet.</div>}
      </PeekShell>
    );
    return props.channelFrame ? props.channelFrame(card) : card;
  }
  return (
    <PeekShell head={
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="avatar"><Identicon seed={data.from} /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who" data-quiet="true">{data.from}</span>
            {data.where ? <span className="lens-peek-scope">{data.where}</span> : null}
            <span className="lens-peek-when">{clock(data.when ?? null)}</span>
          </div>
        </div>
      </div>
    } foot={<Foot {...props} />}>
      <div className="lens-peek-row-cont">
        <div className="lens-peek-text">
          <PeekMessageBody
            content={data.text}
            scope={target.scope}
            compact={!props.expanded}
            showCopy={props.expanded}
          />
        </div>
      </div>
    </PeekShell>
  );
}

// ---- a person or agent named without a Nexus identity here -------------------

/**
 * Show the stored identity and role when there is no confirmed lane.
 */
function PersonPeek({ name, role, state, ...props }: CardProps & { name: string; role?: string; state?: string }) {
  const open = props.actions.open;
  const avatar = <Identicon seed={name} />;
  const waiting = state?.toLowerCase() === "waiting on you";
  const { displayName, peerNode } = splitPeerAgentName(name);
  return (
    <PeekShell head={
      <div className="lens-peek-row">
        {open
          ? <button type="button" className="lens-peek-lead lens-agent-lane-trigger" data-lead="avatar" data-waiting={waiting || undefined} aria-label={`Open ${name}’s lane`} onClick={open}>{avatar}</button>
          : <span className="lens-peek-lead" data-lead="avatar" data-waiting={waiting || undefined}>{avatar}</span>}
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            {open ? <button type="button" className="lens-peek-who lens-agent-lane-trigger" title={name} onClick={open}>{displayName}</button>
              : <span className="lens-peek-who" title={name}>{displayName}</span>}
            {peerNode ? (
              <span className="lens-peek-scope lens-agent-peek-node" data-peer-colour={peerColour(peerNode)} title={`Remote node: ${peerNode}`}>
                @{peerNode}
              </span>
            ) : null}
            {waiting && <AgentPresence state={state} />}
          </div>
          {role ? <div className="lens-peek-snip">{role}</div> : null}
        </div>
      </div>
    } foot={<Foot {...props} />} />
  );
}
