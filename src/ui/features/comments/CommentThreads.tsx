import "./comment-threads.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,

  type RefObject,
} from "react";
import { ChevronRight, CircleCheck, MessageSquarePlus, Send } from "lucide-react";
import { lensRuntimeVisit, useLensRuntimeOptional } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import type {
  CommentCursor,
  CommentEntryView,
  CommentRecipientInput,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import {
  commentDraftKey,
  editCommentDraft,
  readCommentDraft,
  settleCommentDraft,
  type CommentDrafts,
  type CommentVoiceContext,
} from "./commentDrafts";
import {
  CommentPanelUiSeat,
  getCommentPanelUiSeat,
  useCommentPanelStateOwner,
} from "./commentPanelState";
import { NOT_SENT_TOOLTIP, unavailableText } from "./commentFormat";
import {
  CommentCardEntry,
  CommentComposer,
  CommentDeliveryNote,
  CommentKeptDraft,
  CommentLinkedAgentsProvider,
  type CommentLinkedAgents,
  CommentMarksProvider,
  CommentNoticeLine,
  CommentStoreAnnouncer,
  CommentStoreReadOnly,
  CommentSubjectChip,
  CommentReplyLine,
  CommentThreadCard,
  CommentThreadScope,
  CommentUnavailableLine,
  commentCountLabel,
  focusWithRing,
  useFocusRequest,
  type ExplainButtonHandle,
} from "./CommentThreadParts";
import {
  MENTION_OWNER_THREAD,
  MENTION_PENDING,
  MENTION_SAVE_ONLY,
  withOwnerLead,
  type CommentMentionControl,
} from "./CommentMentions";
import { CommentThreadsBoundary } from "./commentThreadsBoundary";
import { markTaskDiscussionSeen } from "./taskDiscussionSeen";
import { useInitialCommentThread } from "./TaskDiscussionMark";
import {
  sameRecipient,
  useCommentThreads,
  type CommentThreadState,
  type CommentWriteResult,
} from "./useCommentThreads";
import {
  SAVE_ONLY,
  mentionTargetsOf,
  ownerOf,
  recipientsDecision,
  type RecipientDecision,
} from "./recipientDecision";
import { canSend } from "./sendComment";

export type CommentThreadsProps = {
  /** What the threads are about. */
  subject: CommentSubjectInput;
  /** Defaults to the runtime comments port; `null` means none is available. */
  port?: CommentsPort | null;
  /** Show the threads with no composer and no actions. */
  readOnly?: boolean;
  /** The host knows the subject is gone or not accessible. */
  unavailableReason?: string | null;
  /** Accessible name of the panel. */
  label?: string;
  /**
   * Where comments can be sent (the host's linked agents and provider send).
   * Absent or `null`: comments are saved here only, as before.
   */
  delivery?: CommentDelivery | null;
  /**
   * `conversation`: keep the selected thread expanded in the project reader.
   * `discussion`: fold existing conversations into one-line previews with a
   * single composer. `card`: a task card's discussion (the task card
   * mock-up): one thread's latest two comments in full, the earlier ones one
   * click away, then one reply row. Who a comment goes to, what is sent and
   * the thread rules are the same in every presentation.
   */
  presentation?: "full" | "discussion" | "conversation" | "card";
  /** Project conversation display only. C40 provenance and stored labels stay unchanged. */
  localAuthorLabel?: (stored: string) => string | undefined;
  /** A tight card (a Board card): the reply hint is one word and the recipient its avatar. */
  tight?: boolean;
  /**
   * Marks density for a narrow side panel: counts, avatars and icons in
   * place of the words they repeat; each word stays as hover and
   * screen-reader text.
   */
  marks?: boolean;
  /** Discussion alias to expand and select when this panel opens. */
  initialThreadRef?: string;
  /** Changes when the same addressed thread is explicitly reopened in this pane. */
  threadOpenRequest?: string;
  /**
   * Show only these of the subject's threads (the Files reader shows one section's
   * threads of a file). The new-thread composer opens when none is shown.
   */
  entryAction?: (entry: CommentEntryView) => import("react").ReactNode;
  /** A recorded event shown with comments, outside the editable thread entries. */
  cardNote?: import("react").ReactNode;
  threadFilter?: (thread: CommentThreadView) => boolean;
  /**
   * When `threadFilter` narrows a multi-section subject (a file), tells
   * whether any unloaded older thread still matches the filter so a section
   * with no older threads of its own does not show a dead "Show older" button.
   */
  hasOlderThreads?: (loaded: readonly CommentThreadView[], olderCursor: CommentCursor) => boolean;
  /**
   * Keeps drafts, the selected reply thread and an open new-thread composer
   * apart for parts of one subject (one section of a file), without a remount.
   */
  scope?: string;
  /**
   * The host refuses a new thread here now (the reason is the composer's
   * hint; Save stays off). Replies to existing threads are unaffected.
   */
  newThreadBlocked?: string | null;
  /**
   * Checked when a new thread is saved, before anything is written (a fresh
   * read of what it is about): a reason refuses, keeping the draft.
   */
  checkBeforeNew?: () => Promise<string | null>;
  /**
   * The action that opened the panel, a new object per action: `create` opens
   * the new-thread composer at once (also beside existing threads, and again
   * after a Cancel); otherwise it closes it so text goes to the opened
   * thread. Drafts are kept either way.
   */
  composeRequest?: { create: boolean } | null;
};

// undefined while initial reads are pending, [] for Save only.
type ComposerTarget = readonly CommentDeliveryTarget[] | undefined;

/** A click whose authority ended (comments refused, even if recovered, or the panel moved on) before it was sent. */
const STALE_CLICK = "Comments became read-only or this panel moved on before this was sent: nothing was sent. Send again.";

/** "triage", "triage and ray", "triage, ray and bravo". */
function namesOf(targets: readonly CommentDeliveryTarget[]): string {
  const names = targets.map((target) => target.label);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Comment threads about one subject (C40). Everything goes through the
 * comments port; nothing here is sent anywhere.
 */
export function CommentThreads(props: CommentThreadsProps) {
  const targets = props.delivery?.targets;
  const linked = useMemo<CommentLinkedAgents | null>(() => {
    const projectTargets = (targets ?? []).filter((target) => !target.direct);
    const projects = new Set(projectTargets.map((target) => target.recipient.projectId));
    if (projects.size !== 1) return null;
    return { projectId: [...projects][0]!, agents: projectTargets.map((target) => target.recipient) };
  }, [targets]);
  return (
    <CommentMarksProvider value={props.marks ?? false}>
      <CommentLinkedAgentsProvider value={linked}>
        <CommentThreadsBoundary label={props.label}>
          <CommentThreadsPanel {...props} />
        </CommentThreadsBoundary>
      </CommentLinkedAgentsProvider>
    </CommentMarksProvider>
  );
}

function CommentThreadsPanel({
  subject,
  port: givenPort,
  readOnly = false,
  unavailableReason = null,
  label = "Comments",
  delivery = null,
  presentation = "full",
  localAuthorLabel,
  tight = false,
  marks = false,
  initialThreadRef,
  threadOpenRequest,
  entryAction,
  cardNote,
  threadFilter,
  hasOlderThreads,
  scope,
  newThreadBlocked = null,
  checkBeforeNew,
  composeRequest = null,
}: CommentThreadsProps) {
  const seatOwner = useCommentPanelStateOwner();
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisit();
  const runtimePort = useRuntimeCommentsPort();
  const sharedOwner =
    givenPort === undefined && seatOwner && seatOwner.runtime === runtime && seatOwner.visit === visit
      ? seatOwner
      : null;
  const port = givenPort === undefined ? (sharedOwner ? sharedOwner.port : runtimePort) : givenPort;
  const threads = useCommentThreads(port, subject, "panel", threadFilter);
  const { identity, state } = threads;
  // Per-scope UI state: a new thread's draft, the selected reply thread and
  // an open new-thread composer belong to one part of the subject.
  const local = scope ? `${identity}#${scope}` : identity;
  const visibleThreads = useMemo(
    () => (threadFilter ? state.threads.filter((entry) => threadFilter(entry.thread)) : state.threads),
    [state.threads, threadFilter],
  );
  const seatKey = subject.kind === "decision" ? `${identity}\u0000${subject.projectId ?? ""}` : identity;
  const localSeat = useMemo(() => new CommentPanelUiSeat(), []);
  const uiSeat = sharedOwner ? getCommentPanelUiSeat(sharedOwner, seatKey) : localSeat;
  const uiState = useSyncExternalStore(uiSeat.subscribe, uiSeat.snapshot, uiSeat.snapshot);
  const { drafts, replyThreads, composingNew } = uiState;
  const setDrafts = useCallback(
    (updater: (current: CommentDrafts) => CommentDrafts) =>
      uiSeat.update((current) => {
        const next = updater(current.drafts);
        return next === current.drafts ? current : { ...current, drafts: next };
      }),
    [uiSeat],
  );
  const setReplyThreads = useCallback(
    (updater: (current: Readonly<Record<string, string>>) => Readonly<Record<string, string>>) =>
      uiSeat.update((current) => {
        const next = updater(current.replyThreads);
        return next === current.replyThreads ? current : { ...current, replyThreads: next };
      }),
    [uiSeat],
  );
  const setComposingNew = useCallback(
    (updater: string | null | ((current: string | null) => string | null)) =>
      uiSeat.update((current) => {
        const next = typeof updater === "function" ? updater(current.composingNew) : updater;
        return next === current.composingNew ? current : { ...current, composingNew: next };
      }),
    [uiSeat],
  );
  const [acks, setAcks] = useState<Readonly<Record<string, string>>>({});
  const card = presentation === "card";
  const conversation = presentation === "conversation";
  const compact = conversation || presentation === "discussion" || card;
  // The card: earlier comments shown, per thread.
  const [earlierShown, setEarlierShown] = useState<Readonly<Record<string, boolean>>>({});
  const selectReply = (id: string) => {
    setReplyThreads((previous) => ({ ...previous, [local]: id }));
    setComposingNew((previous) => previous === local ? null : previous);
  };

  const unavailable = Boolean(unavailableReason) || state.unavailable;
  // A refused comment store (latched in the hook, which also refuses these
  // actions itself): no write and no older page until it recovers.
  const storeRefused = state.storeUnavailable;
  // While read-only, a focus request is retired rather than kept for later.
  const focus = useFocusRequest(storeRefused === null);
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const infoRef = useRef<ExplainButtonHandle>(null);
  const olderTriggerRef = useRef<HTMLButtonElement>(null);
  const olderFocusRef = useRef<{ owner: PanelOwner; idsBefore: Set<string>; release: () => void } | null>(null);
  // The actual owner, as the hook owns it: this port instance and this
  // subject. A new port on the same subject is a new owner.
  const owner = useMemo<PanelOwner>(() => ({ port, identity }), [port, identity]);
  const sendIntent = useSendIntent(panelRef, owner);
  useReadOnlyFocus({ latched: storeRefused !== null, owner, panelRef, titleRef, infoRef, sendIntent });
  const canPage = storeRefused === null;
  const loadedThreads = useMemo(() => state.threads.map((entry) => entry.thread), [state.threads]);
  const showOlderThreads =
    canPage &&
    state.olderThreads !== null &&
    state.hasOlderMatch !== false &&
    (!hasOlderThreads || hasOlderThreads(loadedThreads, state.olderThreads));
  const dropOlderFocus = useCallback(() => {
    const pending = olderFocusRef.current;
    if (!pending) return;
    olderFocusRef.current = null;
    pending.release();
  }, []);
  const requestOlderThreads = useCallback(() => {
    dropOlderFocus();
    const trigger = olderTriggerRef.current;
    if (trigger && document.activeElement === trigger) {
      const cancel = () => dropOlderFocus();
      const onKey = (event: KeyboardEvent) => {
        if (event.key === "Tab") cancel();
      };
      const onFocusIn = (event: FocusEvent) => {
        if (event.target !== trigger) cancel();
      };
      window.addEventListener("keydown", onKey, true);
      window.addEventListener("pointerdown", cancel, true);
      window.addEventListener("focusin", onFocusIn, true);
      window.addEventListener("blur", cancel);
      const release = () => {
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("pointerdown", cancel, true);
        window.removeEventListener("focusin", onFocusIn, true);
        window.removeEventListener("blur", cancel);
      };
      olderFocusRef.current = {
        owner,
        idsBefore: new Set(visibleThreads.map((entry) => entry.thread.id)),
        release,
      };
    }
    void threads.loadOlderThreads(threadFilter);
  }, [dropOlderFocus, owner, threadFilter, threads, visibleThreads]);
  useEffect(() => () => dropOlderFocus(), [dropOlderFocus, owner]);
  useLayoutEffect(() => {
    const pending = olderFocusRef.current;
    if (!pending) return;
    if (pending.owner !== owner) {
      dropOlderFocus();
      return;
    }
    if (state.loadingOlderThreads) return;
    if (showOlderThreads && state.probingOlderMatch) {
      // Paint is non-blocking, but keep the keyboard focus intent alive until
      // the older-match probe settles whether the pager stays mounted.
      if (document.hasFocus() && document.activeElement === document.body && olderTriggerRef.current) {
        focusWithRing(olderTriggerRef.current);
      }
      return;
    }
    dropOlderFocus();
    if (!document.hasFocus()) return;
    const activeEl = document.activeElement;
    const lost = !activeEl || activeEl === document.body || activeEl === olderTriggerRef.current;
    if (!lost) return;
    if (!showOlderThreads) {
      const added = visibleThreads.find((entry) => !pending.idsBefore.has(entry.thread.id));
      const item = added
        ? [...(panelRef.current?.querySelectorAll<HTMLElement>("[data-thread-id]") ?? [])]
            .find((node) => node.getAttribute("data-thread-id") === added.thread.id)
        : undefined;
      const target =
        item?.querySelector<HTMLElement>("summary, button:not([disabled]), [tabindex]:not([tabindex='-1'])")
        ?? titleRef.current;
      if (target) focusWithRing(target);
      return;
    }
    if (activeEl === document.body && olderTriggerRef.current) {
      focusWithRing(olderTriggerRef.current);
    }
  }, [dropOlderFocus, owner, showOlderThreads, state.loadingOlderThreads, state.probingOlderMatch, visibleThreads]);
  const canWrite = !readOnly && !unavailable && canPage && port !== null;
  const newKey = commentDraftKey(local, null);
  // What the panel is on now, for an answer that arrives after an await.
  const latestRef = useRef({ owner, newKey, blocked: newThreadBlocked });
  latestRef.current = { owner, newKey, blocked: newThreadBlocked };
  const taskId = compact && subject.kind === "task" ? subject.taskId : null;
  const contextThreadId = useInitialCommentThread(taskId);
  const requestedThread = initialThreadRef ?? contextThreadId;
  const initial = visibleThreads.find(({ thread }) =>
    initialThreadRef ? thread.alias === initialThreadRef : thread.id === contextThreadId,
  );
  useLayoutEffect(() => {
    if (!initialThreadRef) return;
    setReplyThreads(previous => local in previous ? withoutKey(previous, local) : previous);
    setComposingNew(current => current === local ? null : current);
  }, [local, initialThreadRef, threadOpenRequest]);
  const selectedId = replyThreads[local] ?? initial?.thread.id;
  // While paging to a requested thread, keep the composer off other threads.
  const replyThread = selectedId || requestedThread
    ? visibleThreads.find((entry) => entry.thread.id === selectedId)
    : visibleThreads.find((entry) => (entry.thread.state === "open" || (subject.kind === "decision" && entry.thread.closedReason === "decision decided")));
  // Each fresh action decides the new-thread composer (see `composeRequest`).
  useEffect(() => {
    if (!composeRequest) return;
    if (composeRequest.create) setComposingNew(local);
    else setComposingNew((current) => (current === local ? null : current));
  }, [composeRequest, local]);
  // The subject is done, dropped, decided or withdrawn: nothing starts or
  // reopens here (Owner 2026-11-25); its discussions stay readable.
  const subjectClosed = state.subjectClosed;
  const showNewComposer =
    canWrite &&
    !subjectClosed &&
    (composingNew === local || (state.phase === "ready" && !state.loadError && visibleThreads.length === 0));
  // The save-time check of a new thread: in progress, and its last refusal for this draft.
  const [checkingNew, setCheckingNew] = useState(false);
  const [newRefusal, setNewRefusal] = useState<{ key: string; reason: string } | null>(null);

  // A project row can point past the first page of this task's discussions.
  const { loadOlderThreads } = threads;
  useEffect(() => {
    if (requestedThread && !initial && canPage && state.phase === "ready" && state.olderThreads !== null
      && !state.loadingOlderThreads && !state.loadError) {
      void loadOlderThreads();
    }
  }, [requestedThread, initial, canPage, state.phase, state.olderThreads, state.loadingOlderThreads, state.loadError, loadOlderThreads]);
  useEffect(() => {
    if (!taskId || state.phase !== "ready" || unavailable) return;
    const visibleIds = state.threads.flatMap(({ entries }) => entries.at(-1)?.id ?? []);
    if (!visibleIds.length) return;
    let inView = typeof IntersectionObserver === "undefined";
    const seen = () => {
      if (inView && document.visibilityState === "visible" && document.hasFocus()) {
        markTaskDiscussionSeen(taskId, visibleIds);
      }
    };
    const observer = inView ? null : new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      seen();
    });
    if (panelRef.current) observer?.observe(panelRef.current);
    seen();
    window.addEventListener("focus", seen);
    document.addEventListener("visibilitychange", seen);
    return () => {
      observer?.disconnect();
      window.removeEventListener("focus", seen);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [taskId, state.phase, state.threads, unavailable]);

  // Sending to an agent needs the host's delivery and a port that can record who it went to.
  const deliveryOn = delivery !== null && canSend(port);
  const targets = deliveryOn ? delivery.targets : [];
  const rosterTargets = deliveryOn ? (delivery.rosterTargets ?? []) : [];
  const allTargets = rosterTargets.length ? [...targets, ...rosterTargets] : targets;
  const nameForRecipient = (recipient: CommentRecipientInput) =>
    allTargets.find((candidate) => sameRecipient(candidate.recipient, recipient))?.label
    ?? delivery?.storedRecipientLabel?.(recipient) ?? "Agent";
  // The host's delivery as of its latest render, read AT SEND (T-981, Owner 12-10): who a
  // comment goes to is resolved from it at the click, never from a copy taken while typing.
  const deliveryRef = useRef(delivery);
  deliveryRef.current = delivery;
  const latestDelivery = useCallback(() => deliveryRef.current, []);
  // Who a comment goes to (C40; Owner's rule of 2026-12-10): the owner first, then each agent
  // its own text @mentions. The composer previews that (`recipientsDecision`); Send resolves
  // it again from live data at the click. With no delivery host (or a port that cannot
  // send): Save only. While the delivery is being read: not known yet.
  type Decision = RecipientDecision;
  // @mentions (A-137 to A-140; T-1073 / T-1055 / T-978): linked project agents first (PM
  // first), then unlinked live Gateway agents (`rosterTargets`), so @mentions route even when
  // an agent is not linked to the project or there is no project (a projectless task or
  // file). T-978: same-name targets are deduped to the single best live identity.
  const mentionTargets = useMemo(
    () => (deliveryOn ? mentionTargetsOf(delivery) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deliveryOn, delivery, targets, rosterTargets],
  );
  const mentionCandidates = mentionTargets.map(({ candidate }) => candidate);
  const commentOwner = deliveryOn ? ownerOf(delivery) : null;
  const decide = (key: string): Decision =>
    deliveryOn ? recipientsDecision(delivery, readCommentDraft(drafts, key)) : SAVE_ONLY;
  const ownerCandidate = commentOwner ? mentionCandidates.find((candidate) => candidate.key === commentOwner.linkId) ?? null : null;
  const mentionsFor = (decision: Decision): CommentMentionControl | null => {
    if (!deliveryOn || !mentionCandidates.length) return null;
    return {
      candidates: mentionCandidates,
      owner: ownerCandidate,
      ownerTitle: MENTION_OWNER_THREAD,
      reachOf: (linkId) => {
        const chosen = decision.targets;
        if (chosen === undefined) return { notified: false, reason: MENTION_PENDING };
        // The chip's agent, by link or by its name (a namesake link of the same live agent).
        const name = mentionCandidates.find((candidate) => candidate.key === linkId)?.label.toLowerCase() ?? null;
        if (!chosen.some((target) => target.linkId === linkId || (name !== null && target.label.toLowerCase() === name))) {
          return { notified: false, reason: MENTION_SAVE_ONLY };
        }
        return { notified: true, reason: null };
      },
    };
  };
  // Names are on the Send button (marks included): exactly this comment's recipients.
  const composerLabels = (base: string, decision: Decision, reply = false) => {
    const chosen = decision.targets;
    const names = chosen?.length ? namesOf(chosen) : null;
    const sendTitle = undefined;
    if (conversation && reply && chosen && !names) {
      return { sendText: "Reply", sendLabel: "Reply", sendTitle: "Save reply to this thread", placeholder: "Reply to this thread…" };
    }
    if (!compact) return { sendLabel: names ? `${base} to ${names}` : base, sendTitle };
    const sendText = names ? `Send to ${names}` : chosen ? "Save comment" : "Send";
    if (marks) {
      return {
        sendText: names ? sendText : chosen ? "Save" : "Send",
        sendMark: names ? <Send aria-hidden="true" className="lens-comments-mark-icon" /> : null,
        sendLabel: sendText,
        sendTitle,
        placeholder: names ? `Comment or ask ${names}` : "Write a comment",
      };
    }
    return {
      sendText, sendLabel: sendText, sendTitle,
      placeholder: names ? `Comment or ask ${names} about this` : "Write a comment",
    };
  };
  const deliveryNote = deliveryOn && !delivery.loading && !allTargets.length ? delivery.unavailableReason : null;
  const newDecision = decide(newKey);
  const newTarget = newDecision.targets;

  const edit = useCallback((key: string, text: string, voiceContext?: CommentVoiceContext) => {
    // Nothing is bound while typing (T-981, Owner 12-10): mentions are read again at Send.
    setDrafts((current) => editCommentDraft(current, key, text, voiceContext));
    setAcks((current) => (key in current ? withoutKey(current, key) : current));
  }, [setDrafts]);

  // Saved, and (with a target) handed on to be sent: the row shows the send.
  const acknowledge = (key: string, entry: CommentEntryView | null, sending: boolean) => {
    const text = entry
      ? sending
        ? `Saved as ${entry.alias}.`
        : `Saved as ${entry.alias}. Not sent to an agent yet.`
      : NOT_SENT_TOOLTIP;
    setAcks((current) => ({ ...current, [key]: text }));
  };

  // The Send of a comment (T-981, Owner 12-10): it is saved, then handed to Nexus for the
  // owner and every agent it @mentions, resolved from the host's delivery AT THIS CLICK.
  const sendIntentFor = (key: string, written: string, saveOnly: boolean) => {
    if (!deliveryOn || saveOnly) return undefined;
    const draft = drafts[key];
    const voice = typeof draft === "object" && draft.text === written ? { voiceContext: draft.voiceContext } : {};
    return { delivery: latestDelivery, typed: written, ...voice };
  };

  // `chosen`: who the composer shows it goes to (undefined: not known yet); `saveOnly`: the
  // composer's own Save action.
  const sendTo = async (entry: CommentThreadState, chosen: ComposerTarget, saveOnly = false) => {
    const { thread } = entry;
    const key = commentDraftKey(identity, thread.id);
    const written = readCommentDraft(drafts, key);
    if (!written.trim() || (chosen === undefined && !saveOnly)) return;
    // Owner 12-10: the owner leads the comment it is sent to them in ("@triage I need this to change").
    const body = !saveOnly && chosen?.length ? withOwnerLead(written, commentOwner) : written;
    const intent = sendIntent.capture();
    const send = sendIntentFor(key, written, saveOnly);
    const result = await threads.appendTo(thread.id, body, send);
    sendIntent.settle(intent, result);
    setDrafts((current) => settleCommentDraft(current, key, written, result.ok ? "saved" : "failed"));
    if (result.ok) acknowledge(key, result.entry, Boolean(send && chosen?.length));
  };

  const sendNew = async (saveOnly = false) => {
    const chosen = newTarget;
    const written = readCommentDraft(drafts, newKey);
    // The host's refusal as of this render: checked again at the moment of saving.
    if (!written.trim() || (chosen === undefined && !saveOnly) || newThreadBlocked || checkingNew) return;
    // Owner 12-10: the owner leads the comment it is sent to them in.
    const body = !saveOnly && chosen?.length ? withOwnerLead(written, commentOwner) : written;
    // The CLICK's authority and owner, taken BEFORE any await (the host's
    // preflight check included): after each await they are checked again,
    // and a stale intent opens, appends and sends nothing; the draft stays
    // and a fresh click is needed.
    const click = threads.captureClick();
    const ownerAtStart = owner;
    const keyAtStart = newKey;
    const stale = (): string | null => {
      const now = latestRef.current;
      if (now.owner !== ownerAtStart || now.newKey !== keyAtStart || now.blocked) return "";
      if (!click || !click.live()) return STALE_CLICK;
      return null;
    };
    if (checkBeforeNew) {
      // A fresh check of what the thread is about, before anything is written.
      // Its answer counts only if the click still stands when it arrives;
      // either way the draft stays until saved.
      setCheckingNew(true);
      let reason: string | null;
      try {
        reason = await checkBeforeNew();
      } catch {
        reason = "Lens could not check what this comment is about. Try again.";
      } finally {
        setCheckingNew(false);
      }
      const why = stale();
      if (why !== null) {
        if (why) setNewRefusal({ key: keyAtStart, reason: why });
        return;
      }
      setNewRefusal(reason ? { key: keyAtStart, reason } : null);
      if (reason) return;
    }
    const intent = sendIntent.capture();
    const send = sendIntentFor(newKey, written, saveOnly);
    const result = await threads.startThread(body, send, click);
    sendIntent.settle(intent, result);
    if (compact && result.threadId) {
      const id = result.threadId;
      setReplyThreads((previous) => ({ ...previous, [local]: id }));
    }
    if (result.ok) {
      const threadKey = commentDraftKey(identity, result.threadId);
      setDrafts((current) => settleCommentDraft(current, newKey, written, "saved"));
      acknowledge(threadKey, result.entry, Boolean(send && chosen?.length));
      setComposingNew((current) => (current === local ? null : current));
      focus.request(threadKey);
      return;
    }
    if (result.threadId) {
      // The thread exists but its first comment was not saved: the text
      // moves to that thread, where it can be sent again.
      const threadKey = commentDraftKey(identity, result.threadId);
      // Its recipients move with it: they are read from its own text again.
      setDrafts((current) => settleCommentDraft(current, newKey, written, "failed", threadKey));
      setComposingNew((current) => (current === local ? null : current));
      focus.request(threadKey);
    }
  };

  const newThreadAction = canWrite && subjectClosed && visibleThreads.length > 0 ? (
    <span className="lens-comments-blocked" title={subjectClosed}>
      <Button
        variant="ghost"
        size={compact ? "icon-xs" : "xs"}
        className="lens-comments-new"
        aria-label={`New comment thread: ${subjectClosed}`}
        disabled
      >
        {compact ? <MessageSquarePlus aria-hidden="true" className="lens-comments-mark-icon" /> : "New comment thread"}
      </Button>
    </span>
  ) : canWrite && visibleThreads.length > 0 && composingNew !== local ? (
    <Button
      variant="ghost"
      size={compact ? "icon-xs" : "xs"}
      className="lens-comments-new"
      aria-label="New comment thread"
      title="New comment thread"
      onClick={() => {
        setComposingNew(local);
        focus.request(newKey);
      }}
    >
      {compact ? <MessageSquarePlus aria-hidden="true" className="lens-comments-mark-icon" /> : "New comment thread"}
    </Button>
  ) : null;
  /** Why a closed thread cannot reopen: its subject is closed now, or closed it for good. */
  const reopenBlocked = (thread: CommentThreadView): string | null =>
    subjectClosed ?? (thread.closedReason && !(subject.kind === "decision" && thread.closedReason === "decision decided") ? `Closed (${thread.closedReason}): start a new discussion` : null);
  const renderThread = (entry: CommentThreadState, index: number) => {
    const { thread } = entry;
    const key = commentDraftKey(identity, thread.id);
    const decision = decide(key);
    const target = decision.targets;
    const open = thread.state === "open";
    const replyable = open || (subject.kind === "decision" && thread.closedReason === "decision decided" && !subjectClosed);
    const active = replyThread?.thread.id === thread.id && !showNewComposer;
    const threadAction = canWrite ? (
      open ? (
        <Button
          variant="ghost"
          size={compact ? "icon-xs" : "xs"}
          disabled={entry.busy !== null}
          aria-label={compact ? "Close comment thread" : `Close comment thread ${thread.alias}`}
          title="Close comment thread"
          onClick={() => void threads.closeThread(thread.id)}
        >
          {compact ? <CircleCheck aria-hidden="true" className="lens-comments-mark-icon" /> : "Close"}
        </Button>
      ) : reopenBlocked(thread) ? (
        <span className="lens-comments-blocked" title={reopenBlocked(thread) ?? undefined}>
          <Button variant="ghost" size="xs" disabled
            aria-label={`Reopen comment thread ${thread.alias}: ${reopenBlocked(thread)}`}>
            Reopen
          </Button>
        </span>
      ) : (
        <Button
          variant="ghost"
          size="xs"
          disabled={entry.busy !== null}
          aria-label={compact ? "Reopen comment thread" : `Reopen comment thread ${thread.alias}`}
          title="Reopen comment thread"
          onClick={() => {
            void threads.reopenThread(thread.id).then((ok) => {
              if (ok) {
                if (compact) selectReply(thread.id);
                focus.request(key);
              }
            });
          }}
        >
          Reopen
        </Button>
      )
    ) : null;
    const earlier =
      canPage && entry.olderEntries !== null ? (
        <Button
          variant="ghost"
          size="xs"
          className="lens-comments-more"
          disabled={entry.loadingOlder}
          onClick={() => void threads.loadOlderEntries(thread.id)}
        >
          {entry.loadingOlder ? "Loading earlier comments" : "Show earlier comments"}
        </Button>
      ) : null;
    const composer =
      canWrite && replyable && (!compact || active) ? (
        <CommentComposer
          draftKey={key}
          ref={focus.register(key)}
          label={`Comment on ${thread.alias}`}
          {...composerLabels(`Send comment on ${thread.alias}`, decision, true)}
          value={readCommentDraft(drafts, key)}
          busy={entry.busy !== null || target === undefined}
          acknowledgement={acks[key] ?? null}
          onChange={(text, voiceContext) => {
            if (compact && replyThreads[local] !== thread.id) selectReply(thread.id);
            edit(key, text, voiceContext);
          }}
          onSend={() => void sendTo(entry, target)}
          onSaveOnly={target === undefined ? () => void sendTo(entry, [], true) : undefined}
          saveOnlyBusy={entry.busy !== null}
          mentions={mentionsFor(decision)}
          note={decision.note ?? deliveryNote}
        />
      ) : storeRefused ? (
        <CommentKeptDraft text={readCommentDraft(drafts, key)} />
      ) : null;
    const entryDelivery = deliveryOn
      ? (comment: CommentEntryView) => (
          <CommentDeliveryNote
            entry={comment}
            controls={{
              nameForRecipient,
              sendingTo: entry.sending[comment.id] ?? null,
              outcomes: entry.sendOutcomes[comment.id] ?? null,
            }}
          />
        )
      : undefined;
    return (
      <li key={thread.id} className="lens-comments-thread-item" data-thread-id={thread.id}>
        <CommentThreadCard
          expandedConversation={conversation && entry === (initial ?? replyThread ?? visibleThreads[0])}
          preview={compact}
          initiallyExpanded={entry === initial}
          openRequest={entry === initial ? threadOpenRequest : undefined}
          previewActions={compact && canWrite ? <>{threadAction}{index === 0 && newThreadAction}</> : undefined}
          thread={thread}
          entries={conversation && localAuthorLabel ? entry.entries.map(comment => {
            const { author } = comment;
            if (author.kind !== "user") return comment;
            const label = localAuthorLabel(author.label);
            return label && label !== author.label ? { ...comment, author: { ...author, label } } : comment;
          }) : entry.entries}
          recipients={entry.recipients.map((recipient) => ({ ...recipient, label: nameForRecipient(recipient) }))}
          recipientsError={entry.recipientsError}
          error={entry.error}
          actions={<>
            {compact && canWrite && replyable && !active && (
              <Button variant="ghost" size="xs" aria-label={`Reply to ${thread.alias}`} onClick={() => {
                selectReply(thread.id);
                focus.request(key);
              }}>Reply</Button>
            )}
            {!compact && threadAction}
          </>}
          composer={composer}
          earlier={earlier}
          entryDelivery={entryDelivery}
        />
      </li>
    );
  };

  if (card) {
    const ticket = label === "Ticket comments";
    // The thread on the card: the one replies go to (the requested, the
    // selected, else the first open one), else the first listed.
    const shown = replyThread ?? (requestedThread ? undefined : visibleThreads[0]);
    const others = visibleThreads.filter((entry) => entry !== shown);
    // The reply row's words: the hint, and the action named by the decision.
    const replyLabels = (base: string, decision: Decision, isNew: boolean) => {
      const labels = composerLabels(base, decision);
      const chosen = decision.targets;
      return {
        sendLabel: labels.sendLabel,
        sendTitle: labels.sendTitle ?? labels.sendLabel,
        saves: chosen !== undefined && chosen.length === 0,
        // Recipient-aware in both (A-136): "Comment or ask <who> about this", else "Write a comment".
        placeholder: ticket ? "Comment or @mention…" : tight ? "Comment" : labels.placeholder ?? (isNew ? "Write a comment" : "Reply"),
      };
    };
    const renderCardThread = (entry: CommentThreadState) => {
      const { thread } = entry;
      const key = commentDraftKey(identity, thread.id);
      const decision = decide(key);
      const target = decision.targets;
      const open = thread.state === "open" || (subject.kind === "decision" && thread.closedReason === "decision decided" && !subjectClosed);
      const addressed = Boolean(initialThreadRef && initial?.thread.id === thread.id);
      const all = addressed || earlierShown[thread.id] === true;
      const latest = all ? entry.entries : entry.entries.slice(ticket ? -3 : -2);
      const earlierCount = Math.max(0, thread.entryCount - latest.length);
      const showEarlier = () => {
        setEarlierShown((current) => ({ ...current, [thread.id]: true }));
        if (canPage && entry.olderEntries !== null && entry.entries.length < thread.entryCount) {
          void threads.loadOlderEntries(thread.id);
        }
      };
      const threadAction = canWrite ? (
        open ? (
          <Button variant="ghost" size="icon-xs" disabled={entry.busy !== null} aria-label="Close comment thread"
            title="Close comment thread" onClick={() => void threads.closeThread(thread.id)}>
            <CircleCheck aria-hidden="true" className="lens-comments-mark-icon" />
          </Button>
        ) : reopenBlocked(thread) ? null : (
          <Button variant="ghost" size="xs" disabled={entry.busy !== null} aria-label="Reopen comment thread"
            title="Reopen comment thread" onClick={() => {
              void threads.reopenThread(thread.id).then((ok) => {
                if (ok) {
                  selectReply(thread.id);
                  focus.request(key);
                }
              });
            }}>
            Reopen
          </Button>
        )
      ) : null;
      const entryDelivery = deliveryOn
        ? (comment: CommentEntryView) => (
            <CommentDeliveryNote
              entry={comment}
              controls={{
                nameForRecipient,
                sendingTo: entry.sending[comment.id] ?? null,
                outcomes: entry.sendOutcomes[comment.id] ?? null,
              }}
            />
          )
        : undefined;
      const replying = canWrite && open && !showNewComposer;
      return (
          <article className="lens-comments-card-thread" data-state={thread.state} aria-label={`Comment thread ${thread.alias}`}>
            <div className="lens-comments-card-head">
              <span className="lens-comments-card-label">{ticket ? "Comments" : "Discussion"}</span>
              {!ticket && <span className="lens-comments-card-count" title={`Comment thread ${thread.alias}`}>{thread.alias}</span>}
              <span className="lens-comments-card-count" title={ticket ? `${thread.alias} · ${commentCountLabel(thread.entryCount)}` : commentCountLabel(thread.entryCount)}>{thread.entryCount + (cardNote ? 1 : 0)}</span>
              {open ? null : (
                <span className="lens-comments-card-count" data-state="closed"
                  title={reopenBlocked(thread) ?? undefined}>Closed</span>
              )}
              <span className="lens-comments-card-actions">
                {threadAction}
                {newThreadAction}
              </span>
            </div>
            {earlierCount > 0 && !all ? (
              <button type="button" className="lens-comments-card-earlier" aria-label={`Show ${earlierCount} earlier ${earlierCount === 1 ? "comment" : "comments"}`} onClick={showEarlier}>
                <ChevronRight aria-hidden="true" className="lens-comments-mark-icon" />
                {earlierCount} earlier
              </button>
            ) : null}
            {all && canPage && entry.olderEntries !== null ? (
              <button type="button" className="lens-comments-card-earlier" disabled={entry.loadingOlder}
                onClick={() => void threads.loadOlderEntries(thread.id)}>
                <ChevronRight aria-hidden="true" className="lens-comments-mark-icon" />
                {entry.loadingOlder ? "Loading earlier comments" : `${earlierCount} earlier`}
              </button>
            ) : null}
            {cardNote}
            {latest.length ? (
              <CommentThreadScope thread={thread}>
                <ol className="lens-comments-card-entries">
                  {latest.map((comment) => (
                    <CommentCardEntry
                      key={comment.id}
                      entry={comment}
                      ticket={ticket}
                      action={canWrite ? entryAction?.(comment) : undefined}
                      delivery={entryDelivery && comment.provenance === "local" ? entryDelivery(comment) : undefined}
                    />
                  ))}
                </ol>
              </CommentThreadScope>
            ) : null}
            {entry.error ? <CommentNoticeLine notice={entry.error} /> : null}
          {replying ? (
            <CommentReplyLine
              ref={focus.register(key)}
              voiceScope={taskId ? key : undefined}
              draftKey={key}
              label={`Comment on ${thread.alias}`}
              {...replyLabels(`Send comment on ${thread.alias}`, decision, false)}
              value={readCommentDraft(drafts, key)}
              busy={entry.busy !== null || target === undefined}
              acknowledgement={acks[key] ?? null}
              onChange={(text, voiceContext) => {
                if (replyThreads[local] !== thread.id) selectReply(thread.id);
                edit(key, text, voiceContext);
              }}
              onSend={() => void sendTo(entry, target)}
              onSaveOnly={target === undefined ? () => void sendTo(entry, [], true) : undefined}
              saveOnlyBusy={entry.busy !== null}
              mentions={mentionsFor(decision)}
              note={decision.note ?? deliveryNote}
            />
          ) : storeRefused && open ? (
            <CommentKeptDraft text={readCommentDraft(drafts, key)} />
          ) : null}
        </article>
      );
    };
    return (
      <section
        ref={panelRef}
        className="lens-comments"
        aria-label={label}
        data-presentation={presentation}
        data-tight={tight || undefined}
        data-empty={shown ? undefined : "true"}
      >
        {/* Focusable by script only: where focus goes when recovery removes the info button. */}
        <h3 ref={titleRef} className="lens-comments-sr-only" tabIndex={-1}>Discuss</h3>
        <CommentStoreAnnouncer reason={storeRefused ? storeRefused.reason : null} />
        {storeRefused ? <CommentStoreReadOnly ref={infoRef} reason={storeRefused.reason} /> : null}
        {unavailable ? (
          <CommentUnavailableLine
            reason={unavailableReason || port ? "subject" : "port"}
            text={unavailableReason || (port ? unavailableText(subject) : "Comments are not available in this window.")}
          />
        ) : null}
        {state.loadError && port ? <CommentNoticeLine notice={state.loadError} /> : null}
        {shown ? renderCardThread(shown) : cardNote}
        {showNewComposer ? (
          <CommentReplyLine
            ref={focus.register(newKey)}
            voiceScope={taskId ? newKey : undefined}
            draftKey={newKey}
            label={visibleThreads.length ? "First comment of a new comment thread" : "Start a comment thread"}
            {...replyLabels("Send first comment of a new comment thread", newDecision, true)}
            value={readCommentDraft(drafts, newKey)}
            busy={state.openingThread || newTarget === undefined || Boolean(newThreadBlocked) || checkingNew}
            acknowledgement={null}
            onChange={(text, voiceContext) => {
              setComposingNew(local);
              edit(newKey, text, voiceContext);
            }}
            onSend={() => void sendNew()}
            onSaveOnly={newTarget === undefined ? () => void sendNew(true) : undefined}
            saveOnlyBusy={state.openingThread || Boolean(newThreadBlocked) || checkingNew}
            mentions={mentionsFor(newDecision)}
            note={newThreadBlocked || (newRefusal?.key === newKey ? newRefusal.reason : null) || newDecision.note || deliveryNote}
            onCancel={visibleThreads.length ? () => setComposingNew((current) => (current === local ? null : current)) : undefined}
          />
        ) : storeRefused && !shown ? (
          <CommentKeptDraft text={readCommentDraft(drafts, newKey)} />
        ) : null}
        {state.newThreadError ? <CommentNoticeLine notice={state.newThreadError} /> : null}
        {others.length ? (
          <ul className="lens-comments-card-others" aria-label="Other comment threads">
            {others.map(({ thread }) => (
              <li key={thread.id} data-thread-id={thread.id}>
                <button type="button" className="lens-comments-card-earlier" aria-label={`Show comment thread ${thread.alias}`}
                  onClick={() => selectReply(thread.id)}>
                  <ChevronRight aria-hidden="true" className="lens-comments-mark-icon" />
                  <span className="lens-comments-card-count">{thread.alias}</span>
                  {thread.state === "closed" ? "closed · " : ""}{commentCountLabel(thread.entryCount)}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {showOlderThreads ? (
          <button ref={olderTriggerRef} type="button" className="lens-comments-card-earlier" disabled={state.loadingOlderThreads}
            onClick={requestOlderThreads}>
            {state.loadingOlderThreads ? "Loading older comment threads" : "Show older comment threads"}
          </button>
        ) : null}
        {state.phase === "loading" && !visibleThreads.length ? (
          <p className="lens-comments-empty" role="status">Loading comments</p>
        ) : null}
        {state.phase === "ready" && !visibleThreads.length && !state.loadError && (!canWrite || subjectClosed) && !storeRefused && !tight ? (
          <p className="lens-comments-empty" title={subjectClosed ?? undefined}>
            {subjectClosed ? "No discussion." : "No comments."}
          </p>
        ) : null}
      </section>
    );
  }

  return (
    <section
      ref={panelRef}
      className="lens-comments"
      aria-label={label}
      data-presentation={presentation}
      data-density={marks ? "marks" : undefined}
    >
      <header className="lens-comments-head">
        {/* Focusable by script only: where focus goes when recovery removes the info button. */}
        <h3
          ref={titleRef}
          className={(compact && visibleThreads.length) || marks ? "lens-comments-sr-only" : "lens-comments-title"}
          tabIndex={-1}
        >
          {compact ? "Discuss" : "Comments"}
        </h3>
        {!compact && visibleThreads.length ? (
          <span className="lens-comments-count">
            {visibleThreads.length === 1 ? "1 comment thread" : `${visibleThreads.length} comment threads`}
          </span>
        ) : null}
        {!compact && newThreadAction}
      </header>
      {!compact && <CommentSubjectChip subject={subject} />}
      <CommentStoreAnnouncer reason={storeRefused ? storeRefused.reason : null} />
      {storeRefused ? <CommentStoreReadOnly ref={infoRef} reason={storeRefused.reason} /> : null}
      {unavailable ? (
        <CommentUnavailableLine
          reason={unavailableReason || port ? "subject" : "port"}
          text={unavailableReason || (port ? unavailableText(subject) : "Comments are not available in this window.")}
        />
      ) : null}
      {state.loadError && port ? <CommentNoticeLine notice={state.loadError} /> : null}
      {compact && visibleThreads.length > 0 && (
        <ol className="lens-comments-threads">
          {(initial ? [initial, ...visibleThreads.filter((entry) => entry !== initial)] : visibleThreads).map(renderThread)}
        </ol>
      )}
      {showNewComposer ? (
        <div className="lens-comments-new-thread">
          <CommentComposer
            draftKey={newKey}
            ref={focus.register(newKey)}
            label={visibleThreads.length ? "First comment of a new comment thread" : "Start a comment thread"}
            {...composerLabels("Send first comment of a new comment thread", newDecision)}
            value={readCommentDraft(drafts, newKey)}
            busy={state.openingThread || newTarget === undefined || Boolean(newThreadBlocked) || checkingNew}
            acknowledgement={null}
            onChange={(text, voiceContext) => {
              if (compact) setComposingNew(local);
              edit(newKey, text, voiceContext);
            }}
            onSend={() => void sendNew()}
            onSaveOnly={newTarget === undefined ? () => void sendNew(true) : undefined}
            saveOnlyBusy={state.openingThread || Boolean(newThreadBlocked) || checkingNew}
            mentions={mentionsFor(newDecision)}
            note={newThreadBlocked || (newRefusal?.key === newKey ? newRefusal.reason : null) || newDecision.note || deliveryNote}
            onCancel={
              visibleThreads.length
                ? () => setComposingNew((current) => (current === local ? null : current))
                : undefined
            }
          />
        </div>
      ) : storeRefused ? (
        <CommentKeptDraft text={readCommentDraft(drafts, newKey)} />
      ) : null}
      {state.newThreadError ? <CommentNoticeLine notice={state.newThreadError} /> : null}
      {state.phase === "loading" && !visibleThreads.length ? (
        <p className="lens-comments-empty" role="status">
          Loading comments
        </p>
      ) : null}
      {state.phase === "ready" && !visibleThreads.length && !state.loadError && (!canWrite || subjectClosed) && !storeRefused ? (
        <p className="lens-comments-empty">{subjectClosed ?? "No comments."}</p>
      ) : null}
      {!compact && visibleThreads.length ? (
        <ol className="lens-comments-threads">{visibleThreads.map(renderThread)}</ol>
      ) : null}
      {showOlderThreads ? (
        <Button
          ref={olderTriggerRef}
          variant="ghost"
          size="xs"
          className="lens-comments-more"
          disabled={state.loadingOlderThreads}
          onClick={requestOlderThreads}
        >
          {state.loadingOlderThreads ? "Loading older comment threads" : "Show older comment threads"}
        </Button>
      ) : null}
    </section>
  );
}

/**
 * A Send dispatched from a control of this panel that held the focus (the
 * Send button, or the composer for Ctrl+Enter): this owner, that control.
 * Send is disabled while the save is out and the browser then drops its
 * focus to the body, so by the refusal the panel may no longer hold it.
 */
type SendIntent = { owner: PanelOwner; control: Element; release: () => void };

/** One owner of the panel's state: compared by object identity, never by its subject key alone. */
type PanelOwner = { port: CommentsPort | null; identity: string };

type SendIntentControl = {
  current: RefObject<SendIntent | null>;
  /** At dispatch: record the focused control of this panel, superseding any earlier intent. */
  capture: () => SendIntent | null;
  /** When that operation settles: kept only for a store refusal, for the switch to read-only. */
  settle: (intent: SendIntent | null, result: CommentWriteResult) => void;
  drop: (only?: SendIntent | null) => void;
};

/**
 * The intent is invalidated by any sign the person left on purpose after the
 * dispatch: a Tab, a pointer press anywhere (blank space included), focus
 * arriving on any other element (another panel included) or the window
 * losing focus. Success, a non-store failure, a newer Send, a task switch and
 * unmount drop it too.
 */
function useSendIntent(panel: RefObject<HTMLElement>, owner: PanelOwner): SendIntentControl {
  const current = useRef<SendIntent | null>(null);
  const drop = useCallback((only?: SendIntent | null) => {
    const intent = current.current;
    if (!intent || (only !== undefined && only !== intent)) return;
    current.current = null;
    intent.release();
  }, []);
  const capture = useCallback((): SendIntent | null => {
    drop();
    if (typeof document === "undefined") return null;
    const control = document.activeElement;
    const node = panel.current;
    if (!control || control === document.body || !node || !node.contains(control)) return null;
    const intent: SendIntent = { owner, control, release: () => undefined };
    const leave = () => drop(intent);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") leave();
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target !== control) leave();
    };
    document.addEventListener("pointerdown", leave, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("blur", leave);
    intent.release = () => {
      document.removeEventListener("pointerdown", leave, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("blur", leave);
    };
    current.current = intent;
    return intent;
  }, [drop, owner, panel]);
  const settle = useCallback(
    (intent: SendIntent | null, result: CommentWriteResult) => {
      if (result.ok || result.error.code !== "store_unavailable") drop(intent);
    },
    [drop],
  );
  // Another owner (a task switch, or a new port on the same subject) or
  // unmount drops it.
  useEffect(() => () => drop(), [drop, owner]);
  return useMemo(() => ({ current, capture, settle, drop }), [capture, settle, drop]);
}

/**
 * Where focus goes when the panel switches to read-only and back:
 * - To read-only: to the info button, as the app did it (a visible ring, no
 *   tooltip), only if this panel's focused control was taken away: the panel
 *   held the focus in the switching render, or a Send intent of this owner is
 *   still valid and focus fell to the body (or stayed on the disabled
 *   control). Never from another pane, a background refresh with nothing
 *   focused here, or a repeated refusal.
 * - Back: to the Comments heading, only for the owner that switched to
 *   read-only itself, and only if focus was on the info button or in its
 *   open popover and is lost with them. Never to a composer, never from a
 *   surviving control, never across a task switch or a new port.
 * The owner is the port instance and the subject together: a new owner's
 * first renders still show the previous owner's state, so a switch counts
 * only between two renders of the same owner. An inactive window never gets
 * a programmatic focus move, and none is kept for its return. Switching
 * renders still see the DOM before their commit, so they record where the
 * focus was.
 */
function useReadOnlyFocus({
  latched,
  owner,
  panelRef,
  titleRef,
  infoRef,
  sendIntent,
}: {
  latched: boolean;
  owner: PanelOwner;
  panelRef: RefObject<HTMLElement>;
  titleRef: RefObject<HTMLHeadingElement>;
  infoRef: RefObject<ExplainButtonHandle>;
  sendIntent: SendIntentControl;
}) {
  const seen = useRef<{ latched: boolean; owner: PanelOwner; latchedBy: PanelOwner | null }>({
    latched,
    owner,
    latchedBy: null,
  });
  const panelHeldFocus = useRef(false);
  const explanationHeldFocus = useRef(false);
  const sameOwner = seen.current.owner === owner;
  if (sameOwner && latched && !seen.current.latched) panelHeldFocus.current = focusIsWithin(panelRef.current);
  if (sameOwner && !latched && seen.current.latched && seen.current.latchedBy === owner) {
    explanationHeldFocus.current = focusIsOnExplanation(infoRef.current?.button() ?? null);
  }
  useLayoutEffect(() => {
    const before = seen.current;
    const same = before.owner === owner;
    if (same && latched && !before.latched) {
      const intent = sendIntent.current.current;
      const intended = intent !== null && intent.owner === owner;
      if (windowIsActive() && (panelHeldFocus.current || intended) && focusWasLost(intent?.control ?? null)) {
        infoRef.current?.focusAutomatically();
      }
    } else if (same && !latched && before.latched && before.latchedBy === owner) {
      const title = titleRef.current;
      if (windowIsActive() && explanationHeldFocus.current && title && focusWasLost(null)) focusWithRing(title);
    }
    // An intent is honoured once, on this owner's switch; never later.
    if (!same || latched !== before.latched) sendIntent.drop();
    panelHeldFocus.current = false;
    explanationHeldFocus.current = false;
    seen.current = {
      latched,
      owner,
      // Only a switch by this very owner makes the read-only state its own.
      latchedBy: !same || !latched ? null : before.latched ? before.latchedBy : owner,
    };
  }, [latched, owner, panelRef, titleRef, infoRef, sendIntent]);
}

/** The window has focus: only then may the app move focus by script. */
function windowIsActive(): boolean {
  return typeof document !== "undefined" && document.hasFocus();
}

function focusIsWithin(node: HTMLElement | null): boolean {
  if (!node || typeof document === "undefined") return false;
  const active = document.activeElement;
  return Boolean(active && active !== document.body && node.contains(active));
}

/** Focus is on the info button, or inside the popover it controls. */
function focusIsOnExplanation(button: HTMLButtonElement | null): boolean {
  if (!button || typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  if (active === button) return true;
  const controlled = button.getAttribute("aria-controls");
  const popover = controlled ? document.getElementById(controlled) : null;
  return Boolean(popover && popover.contains(active));
}

/**
 * The focused control is gone: focus is on the body, nowhere, on a removed
 * node, or still on the intent's control now that it is disabled.
 */
function focusWasLost(control: Element | null): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || !active.isConnected) return true;
  return active === control && (control as HTMLButtonElement).disabled === true;
}

/** Send's accessible name says where it goes when it goes to an agent. */
function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
