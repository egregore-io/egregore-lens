import "./comment-threads.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronRight, CircleCheck, MessageSquarePlus, Send, UserPlus, Users } from "lucide-react";
import { lensRuntimeVisit, useLensRuntimeOptional } from "@/runtime";
import { Button, Identicon, Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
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
} from "./commentDrafts";
import {
  CommentPanelUiSeat,
  getCommentPanelUiSeat,
  useCommentPanelStateOwner,
  type CommentChoice,
} from "./commentPanelState";
import { NOT_SENT_TOOLTIP, SAVE_ONLY_OPTION, SEND_TO_LABEL, unavailableText } from "./commentFormat";
import {
  CommentCardEntry,
  CommentComposer,
  CommentDeliveryNote,
  CommentKeptDraft,
  CommentMembershipChecklist,
  CommentLinkedAgentsProvider,
  type CommentLinkedAgents,
  CommentMarksProvider,
  CommentNoticeLine,
  CommentStoreAnnouncer,
  CommentStoreReadOnly,
  CommentSubjectChip,
  CommentRecipientsFace,
  CommentReplyLine,
  CommentTargetChecklist,
  CommentTargetPicker,
  CommentThreadCard,
  CommentThreadScope,
  CommentUnavailableLine,
  commentCountLabel,
  focusWithRing,
  joinsThreadText,
  targetsInPickerOrder,
  useFocusRequest,
  type ExplainButtonHandle,
} from "./CommentThreadParts";
import {
  isMentioned,
  MENTION_NOT_IN_SEND_TO,
  MENTION_NOT_ON_THREAD,
  MENTION_PENDING,
  MENTION_SAVE_ONLY,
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
  NOT_LINKED_HERE,
  SAVE_ONLY,
  WAITING,
  defaultDecision,
  linkedTargetOf,
  membersOf as membersOfThread,
  membershipUnread,
  registeredOf as registeredRowsOf,
  removedFrom,
  type RecipientDecision,
} from "./recipientDecision";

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
   * `discussion`: fold existing conversations into one-line previews with a
   * single composer. `card`: a task card's discussion (the task card
   * mock-up): one thread's latest two comments in full, the earlier ones one
   * click away, then one reply row. Who a comment goes to, what is sent and
   * the thread rules are the same in every presentation.
   */
  presentation?: "full" | "discussion" | "card";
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
  /** Optional inline one-click owner picker rendered on unsent drafts with no recipients. */
  renderDraftOwnerPicker?: () => ReactNode;
};

// undefined while initial reads are pending, [] for Save only.
type ComposerTarget = readonly CommentDeliveryTarget[] | undefined;

/** An explicitly chosen agent is no longer linked: the draft waits for a new choice. */
const CHOOSE_AGAIN = "An agent you chose is no longer linked to this project. Choose who it goes to again.";
/** A click whose authority ended (comments refused, even if recovered, or the panel moved on) before it was sent. */
const STALE_CLICK = "Comments became read-only or this panel moved on before this was sent: nothing was sent. Send again.";
/** Said in the recipient list while who the thread goes to is not known: never "no one". */
const MEMBERS_PENDING = "Reading who this thread goes to.";
const MEMBERS_FAILED = "Lens could not read who this thread goes to.";

/**
 * One explicit pick for one comment: the agent's link and exact identity,
 * and the thread recipient row it was picked as (`null`: picked to join a
 * thread with no recipient, or a new thread's first recipient).
 */
type Choice = CommentChoice;

/** The recipients @mentions put in one draft's Send to, and whether a choice stood before them. */
type MentionPicks = { hadChoice: boolean; added: readonly string[] };

/** One recipient identity as a key. */
function identityKey(recipient: CommentRecipientInput): string {
  return [recipient.projectId, recipient.kind, recipient.source, recipient.targetId].join("\u0000");
}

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
  tight = false,
  marks = false,
  initialThreadRef,
  threadOpenRequest,
  threadFilter,
  hasOlderThreads,
  scope,
  newThreadBlocked = null,
  checkBeforeNew,
  composeRequest = null,
  renderDraftOwnerPicker,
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
  const { drafts, choices, replyThreads, composingNew } = uiState;
  const setDrafts = useCallback(
    (updater: (current: CommentDrafts) => CommentDrafts) =>
      uiSeat.update((current) => {
        const next = updater(current.drafts);
        return next === current.drafts ? current : { ...current, drafts: next };
      }),
    [uiSeat],
  );
  const setChoices = useCallback(
    (updater: (current: Readonly<Record<string, readonly Choice[]>>) => Readonly<Record<string, readonly Choice[]>>) =>
      uiSeat.update((current) => {
        const next = updater(current.choices);
        return next === current.choices ? current : { ...current, choices: next };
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
  // The agents a mention put in a draft's Send to (so removing the chip takes them out again).
  // Kept apart from the person's own Send to picks: a recipient here is
  // mention-derived and leaves Send to when its @name leaves the text (by the
  // chip's ×, Backspace or any rewrite). One the person ticks by hand is not.
  const [mentionPicks, setMentionPicks] = useState<Readonly<Record<string, MentionPicks>>>({});
  const mentionPicksRef = useRef(mentionPicks);
  mentionPicksRef.current = mentionPicks;
  /** Take mention-derived recipients out of a draft's Send to (the manual picks stay). */
  const dropMentionPicks = useCallback((key: string, linkIds: readonly string[]) => {
    const mentioned = mentionPicksRef.current[key];
    const gone = linkIds.filter((id) => mentioned?.added.includes(id));
    if (!mentioned || !gone.length) return;
    const added = mentioned.added.filter((id) => !gone.includes(id));
    setChoices((current) => {
      const choice = current[key];
      if (!choice) return current;
      const rest = choice.filter((pick) => !gone.includes(pick.linkId));
      // Back to no choice when only mentions had made one (the default decides again).
      return rest.length === 0 && !mentioned.hadChoice ? withoutKey(current, key) : { ...current, [key]: rest };
    });
    const next = added.length ? { ...mentionPicksRef.current, [key]: { ...mentioned, added } } : withoutKey(mentionPicksRef.current, key);
    mentionPicksRef.current = next;
    setMentionPicks(next);
  }, [setChoices]);
  const card = presentation === "card";
  const compact = presentation === "discussion" || card;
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
  // Each replier suggestion's exact identity as first shown, for this owner only.
  const replierBindings = useRef<{ owner: PanelOwner; bound: Map<string, string> }>({ owner, bound: new Map() });
  if (replierBindings.current.owner !== owner) replierBindings.current = { owner, bound: new Map() };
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

  // Sending to an agent needs the host's delivery and a port that admits.
  const deliveryOn =
    delivery !== null &&
    port !== null &&
    typeof port.admitForDelivery === "function" &&
    typeof port.recordReceipt === "function";
  const targets = deliveryOn ? delivery.targets : [];
  const rosterTargets = deliveryOn && !delivery.fileOwnerOnly ? (delivery.rosterTargets ?? []) : [];
  const allTargets = rosterTargets.length ? [...targets, ...rosterTargets] : targets;
  const nameForRecipient = (recipient: CommentRecipientInput) =>
    allTargets.find((candidate) => sameRecipient(candidate.recipient, recipient))?.label
    ?? delivery?.storedRecipientLabel?.(recipient) ?? "Agent";
  // The roster as last rendered: a suggestion pressed later is checked against it.
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const allTargetsRef = useRef(allTargets);
  allTargetsRef.current = allTargets;
  // The host's CURRENT roster, read when a send checks it (not at the click):
  // a picked link must still be linked, as that exact link, before anything
  // is added or admitted for it (explicit-choice successor 3, Bravo 2026-11-24).
  const roster = useMemo(() => ({
    linked: (target: CommentDeliveryTarget) => allTargetsRef.current.some((candidate) =>
      candidate.linkId === target.linkId && sameRecipient(candidate.recipient, target.recipient)),
  }), []);
  const linkedTarget = (recipient: CommentRecipientInput) => linkedTargetOf(targets, recipient);
  /** The thread's registered recipients that are linked here, with their rows. */
  const membersOf = (entry: CommentThreadState) => membersOfThread(targets, entry);
  // Who a draft goes to (C40 as on b2dfeeb7, the explicit-choice cut and its
  // successor, Bravo 2026-11-24):
  // - With no delivery host (or a port that cannot send): Save only, always.
  // - The person's explicit choice. On a thread with recipients, among its
  //   registered rows: each pick must still be that exact identity AND that
  //   row, or a fresh choice is needed (a subset changes no membership). A
  //   pick to JOIN stands only while the thread has no recipient (or for a
  //   new thread): the button says it adds them. A choice among registered
  //   members never becomes an add-and-send. Save only always.
  // - Else the registered rows, counted BEFORE filtering to linked agents:
  //   several need a choice (never a group send or a substitute); one is the
  //   default if linked here; none, with membership and removals KNOWN: the
  //   project manager, then the assignee (not removed), offered as a visible
  //   "Add <name> to thread and send", else Save only.
  // - Pending, failed or incomplete evidence is never "none": no automatic
  //   send and no saved-row shortcut; local Save only stays available.
  // The default (no choice) is `defaultDecision`, shared with the decision
  // note sender so a host's own Send never picks differently.
  type Decision = RecipientDecision;
  const decide = (key: string, entry: CommentThreadState | null): Decision => {
    const choice = choices[key];
    const chooseAgain: Decision = { targets: undefined, note: CHOOSE_AGAIN, registers: false };
    if (!deliveryOn) return SAVE_ONLY;
    if (delivery.fileOwnerOnly) {
      if (choice?.length === 0) return SAVE_ONLY;
      if (delivery.loading) return WAITING;
      const owner = targets[0];
      return owner?.direct
        ? { targets: [owner], note: null, registers: false }
        : SAVE_ONLY;
    }
    if (!choice) return defaultDecision(delivery, entry);
    if (choice.length === 0) return SAVE_ONLY;
    if (delivery.loading) return WAITING;
    const resolve = (pick: Choice) =>
      allTargets.find((target) => target.linkId === pick.linkId && identityKey(target.recipient) === pick.identity) ?? null;
    const picked = choice.map(resolve);
    const allLinked = (list: (CommentDeliveryTarget | null)[]): list is CommentDeliveryTarget[] => list.every(Boolean);
    if (!entry) {
      if (!allLinked(picked) || !choice.every((pick) => pick.rowId === null)) return chooseAgain;
      const linkedJoins = picked.filter((target) => !target.direct);
      return linkedJoins.length > 0
        ? {
            targets: picked,
            note: null,
            registers: true,
            ...(linkedJoins.length < picked.length ? { joins: linkedJoins } : {}),
          }
        : { targets: picked, note: null, registers: false };
    }
    const unread = membershipUnread(entry);
    if (unread) return unread;
    if (!allLinked(picked)) return chooseAgain;
    const isDirectPick = (pick: Choice) =>
      Boolean(allTargets.find((target) => target.linkId === pick.linkId && identityKey(target.recipient) === pick.identity)?.direct);
    const registered = (pick: Choice) =>
      isDirectPick(pick) ||
      (pick.rowId !== null &&
        entry.recipients.some((row) => row.id === pick.rowId && identityKey(row) === pick.identity));
    const asRegistered = choice.every(registered);
    if (asRegistered) return { targets: picked, note: null, registers: false };
    const joining = entry.recipients.length === 0 && choice.every((pick) => pick.rowId === null);
    if (joining) {
      const linkedJoins = picked.filter((target) => !target.direct);
      return linkedJoins.length > 0
        ? {
            targets: picked,
            note: null,
            registers: true,
            ...(linkedJoins.length < picked.length ? { joins: linkedJoins } : {}),
          }
        : { targets: picked, note: null, registers: false };
    }
    // An @mention of a linked agent not on the thread adds them to it with
    // this send (T-968, TH-364): every other pick is a registered member or
    // direct roster target, and each linked joiner is one the text still mentions.
    const mentioned = mentionPicks[key]?.added ?? [];
    const memberIds = new Set(membersOf(entry).map((member) => member.target.linkId));
    const joiners = choice.filter((pick) => !registered(pick));
    const mentionJoin = joiners.length > 0 && joiners.every((pick) =>
      pick.rowId === null && mentioned.includes(pick.linkId) && !memberIds.has(pick.linkId)
      && !entry.recipients.some((row) => identityKey(row) === pick.identity));
    if (!mentionJoin) return chooseAgain;
    const joins = picked.filter((target) => joiners.some((pick) => pick.linkId === target.linkId));
    return { targets: picked, note: null, registers: true, joins };
  };
  /** link id → thread recipient row, for the thread's registered recipients (sent through their rows). */
  const registeredOf = (entry: CommentThreadState | null): Record<string, string> => registeredRowsOf(targets, entry);
  // Suggestions (Bravo 2026-11-24): an Add chip from source data: an agent
  // whose reply names it (an UNVERIFIED match: "suggested from reply id" for
  // a relay or reply-door author id, "suggested from reply name" for a script
  // name; never "replied here"), the recipients of the newest other thread
  // here, and the agent of the last accepted send (both exact identities).
  // Each chip keeps the exact identity it was first shown for in this panel:
  // replaced by a namesake (another source or agent), it disappears. Missing,
  // ambiguous (a namesake) or unlinked: no chip. A chip adds; it never sends.
  type Suggestion = { target: CommentDeliveryTarget; why: string };
  // `chosen`: who the draft goes to now. An agent it already goes to is not
  // offered again as a chip (it is the recipient control's face: one agent
  // shown once, never twice).
  const suggestionsOf = (entry: CommentThreadState, chosen: ComposerTarget): Suggestion[] => {
    if (delivery?.fileOwnerOnly || !entry.membershipKnown || entry.recipientsError) return [];
    const taken = new Set([
      ...membersOf(entry).map((member) => member.target.linkId),
      ...(chosen ?? []).map((target) => target.linkId),
    ]);
    const found = new Map<string, Suggestion>();
    const offer = (target: CommentDeliveryTarget | null | undefined, why: string) => {
      if (!target || taken.has(target.linkId) || found.has(target.linkId) || removedFrom(entry, target)) return;
      found.set(target.linkId, { target, why });
    };
    const bindings = replierBindings.current.bound;
    // Reply evidence is UNBOUND (Bravo 2026-11-24: no relay-time binding): a
    // reply names an author id (relay, reply door) or a name (script), never
    // a proven identity. It is offered only as an explicitly unverified match
    // ("suggested from reply id" or "… name", never "replied here"), with the
    // destination's own avatar and source shown before Add. A chip keeps the
    // exact identity it was first shown for: when that identity is replaced
    // (a namesake on another source), the chip disappears and a deliberate
    // new choice is needed from the project's current agents.
    for (const replier of entry.repliers) {
      const script = replier.via === "script";
      const why = script ? "suggested from reply name" : "suggested from reply id";
      const bindingKey = [entry.thread.id, replier.via, replier.authorId].join("\u0000");
      const bound = bindings.get(bindingKey);
      if (bound !== undefined) {
        offer(targets.find((target) => identityKey(target.recipient) === bound), why);
        continue;
      }
      const matches = script
        ? targets.filter((target) => target.label === replier.authorId)
        : targets.filter((target) => target.recipient.targetId === replier.authorId);
      if (matches.length !== 1) continue;
      bindings.set(bindingKey, identityKey(matches[0]!.recipient));
      offer(matches[0], why);
    }
    const other = state.threads.find((candidate) => candidate.thread.id !== entry.thread.id && candidate.membershipKnown);
    if (other) for (const member of membersOf(other)) offer(member.target, "on another thread here");
    if (state.lastSent) offer(linkedTarget(state.lastSent), "last sent");
    return [...found.values()];
  };
  const addToThread = (entry: CommentThreadState, target: CommentDeliveryTarget) => {
    // The exact identity shown: still linked now, or no action (never a namesake).
    if (!targetsRef.current.some((candidate) => sameRecipient(candidate.recipient, target.recipient))) return;
    void threads.addToThread(entry.thread.id, target.recipient, target.label);
  };
  const staleChoice = (key: string): boolean => {
    const choice = choices[key];
    return Boolean(choice?.length && !delivery?.loading
      && choice.some((pick) => !allTargets.some((target) => target.linkId === pick.linkId && identityKey(target.recipient) === pick.identity)));
  };
  /** The picks of a choice that still stand (linked or live roster as that identity, and its row still there when picked as one). */
  const standingPicks = (key: string, entry: CommentThreadState | null): readonly string[] =>
    (choices[key] ?? [])
      .filter((pick) => allTargets.some((target) => target.linkId === pick.linkId && identityKey(target.recipient) === pick.identity))
      .filter((pick) => pick.rowId === null || Boolean(entry?.recipients.some((row) => row.id === pick.rowId)))
      .map((pick) => pick.linkId);
  /** The checklist's ticks: who it goes to, or the picks still standing of a choice that needs renewing. */
  const pickerValueFor = (key: string, chosen: ComposerTarget, entry: CommentThreadState | null): readonly string[] | undefined => {
    if (chosen) return chosen.map((target) => target.linkId);
    return choices[key] ? standingPicks(key, entry) : undefined;
  };
  /** One pick, bound to the exact identity and, on a thread with recipients, its registered row. */
  const pickOf = (target: CommentDeliveryTarget, entry: CommentThreadState | null): Choice => {
    const row = !target.direct && entry && entry.recipients.length > 0
      ? entry.recipients.find((recipient) => sameRecipient(recipient, target.recipient))
      : undefined;
    return { linkId: target.linkId, identity: identityKey(target.recipient), rowId: row?.id ?? null };
  };
  // @mentions (A-137 to A-140; T-968 from TH-364; T-1073 / T-1055 / T-978):
  // Linked project agents appear first (PM first), followed by unlinked live
  // Gateway agents (`rosterTargets`) so @mentions route even when an agent is
  // not linked to the project or the task has no project.
  // T-978: dedupe same-name targets (shadowed roster copies, cross-project
  // duplicates, or stale unavailable records alongside a live identity) so a
  // mention resolves to the single best live identity and never renders a
  // second greyed "Not in Send to" chip.
  const mentionsFor = (key: string, decision: Decision, entry: CommentThreadState | null): CommentMentionControl | null => {
    if (!deliveryOn || delivery.fileOwnerOnly || !allTargets.length) return null;
    const projectManager = delivery.projectManagerLinkId ?? null;
    const unknown = Boolean(entry && (!entry.membershipKnown || entry.recipientsError));
    const memberIds = entry && !unknown && entry.recipients.length > 0
      ? new Set(membersOf(entry).map((member) => member.target.linkId))
      : null;
    const chosenIds = new Set((decision.targets ?? []).map((target) => target.linkId));
    const outside = (linkId: string) => memberIds !== null && !memberIds.has(linkId);
    const stateScore = (state: CommentDeliveryTarget["state"]): number => {
      if (state === "online") return 100;
      if (state === "offline") return 80;
      if (state === "unresolved") return 10;
      return 0;
    };
    const candidateScore = (target: CommentDeliveryTarget, isDirect: boolean): number => {
      let score = stateScore(target.state);
      if (chosenIds.has(target.linkId)) score += 1000;
      if (memberIds?.has(target.linkId)) score += 200;
      if (!target.shadowedByRoster) score += 40;
      if (target.linkId === projectManager) score += 20;
      if (!isDirect) score += 10;
      return score;
    };
    const ordered: Array<{ target: CommentDeliveryTarget; isDirect: boolean }> = [
      ...targetsInPickerOrder(targets, projectManager)
        .filter((target) => !target.shadowedByRoster || chosenIds.has(target.linkId))
        .map((target) => ({ target, isDirect: Boolean(target.direct) })),
      ...rosterTargets.map((target) => ({ target, isDirect: true })),
    ];
    const bestByName = new Map<string, { index: number; score: number }>();
    const deduped: Array<{ target: CommentDeliveryTarget; isDirect: boolean }> = [];
    for (const item of ordered) {
      const nameKey = item.target.label.replace(/^@/, "").trim().toLowerCase();
      if (!nameKey) {
        deduped.push(item);
        continue;
      }
      const score = candidateScore(item.target, item.isDirect);
      const prev = bestByName.get(nameKey);
      if (!prev) {
        bestByName.set(nameKey, { index: deduped.length, score });
        deduped.push(item);
      } else if (score > prev.score) {
        deduped[prev.index] = item;
        bestByName.set(nameKey, { index: prev.index, score });
      }
    }
    const candidates = deduped.map(({ target, isDirect }) => ({
      key: target.linkId,
      label: target.label,
      seed: target.direct?.agentId ?? target.recipient.targetId,
      pm: !isDirect && target.linkId === projectManager,
      projectId: isDirect ? null : target.recipient.projectId,
      note: isDirect
        ? (targets.some((candidate) => !candidate.direct) ? "direct · not in project" : null)
        : (outside(target.linkId) ? "joins this thread" : null),
    }));
    return {
      candidates,
      reachOf: (linkId) => {
        const chosen = decision.targets;
        if (chosen === undefined) return { notified: false, reason: MENTION_PENDING };
        if (chosen.length === 0) return { notified: false, reason: MENTION_SAVE_ONLY };
        if (chosen.some((target) => target.linkId === linkId)) return { notified: true, reason: null };
        const isDirect = Boolean(allTargets.find((target) => target.linkId === linkId)?.direct);
        return { notified: false, reason: !isDirect && outside(linkId) ? MENTION_NOT_ON_THREAD : MENTION_NOT_IN_SEND_TO };
      },
      onPick: (linkId) => {
        // Linked non-members join the thread; unlinked live roster agents route directly.
        const target = allTargets.find((candidate) => candidate.linkId === linkId);
        if (!target || (unknown && !target.direct)) return;
        const defaults = (decision.targets ?? []).map((chosen) => pickOf(chosen, entry));
        const had = key in choices;
        const base = choices[key] ?? defaults;
        if (base.some((pick) => pick.linkId === linkId)) return;
        setChoices((current) => ({ ...current, [key]: [...(current[key] ?? defaults), pickOf(target, entry)] }));
        const current = mentionPicksRef.current;
        const next = { ...current, [key]: { hadChoice: current[key]?.hadChoice ?? had, added: [...(current[key]?.added ?? []), linkId] } };
        mentionPicksRef.current = next;
        setMentionPicks(next);
      },
      // The chip's × also edits the text, which drops the pick (see `edit`); this covers a label the text cannot show.
      onRemove: (linkId) => dropMentionPicks(key, [linkId]),
    };
  };
  const picker = (key: string, chosen: ComposerTarget, entry: CommentThreadState | null) => {
    // A stale choice keeps the control (even with no agent left), so it can be changed or made Save only.
    if (!deliveryOn || (!allTargets.length && !delivery.loading && !staleChoice(key))) return null;
    // A pick is bound to the exact identity and, on a thread with recipients, its registered row.
    const choose = (linkIds: readonly string[]) => {
      setChoices((current) => ({
        ...current,
        [key]: linkIds.flatMap((linkId): Choice[] => {
          const target = allTargets.find((candidate) => candidate.linkId === linkId);
          return target ? [pickOf(target, entry)] : [];
        }),
      }));
      // A hand-made choice is the person's: mention picks it unticked are gone; any it ticks are manual.
      const mentioned = mentionPicksRef.current[key];
      if (mentioned) {
        const added = mentioned.added.filter((id) => linkIds.includes(id));
        const next = added.length ? { ...mentionPicksRef.current, [key]: { hadChoice: true, added } } : withoutKey(mentionPicksRef.current, key);
        mentionPicksRef.current = next;
        setMentionPicks(next);
      }
    };
    // On a thread with recipients, this comment is for some of them; on a
    // new thread or one with no recipient, any linked agent (it joins).
    // While who the thread goes to is not known, there is no one to pick, and
    // the list says why (never "no one").
    const unknownMembers = Boolean(!delivery.fileOwnerOnly && entry && (!entry.membershipKnown || entry.recipientsError));
    const members = !entry || delivery.fileOwnerOnly ? null
      : unknownMembers ? []
        : entry.recipients.length > 0 ? membersOf(entry).map((member) => member.target) : null;
    const membersNote = !entry || delivery.fileOwnerOnly ? null
      : entry.recipientsError ? MEMBERS_FAILED
        : !entry.membershipKnown ? MEMBERS_PENDING
          : members && members.length === 0 ? NOT_LINKED_HERE : null;
    const value = pickerValueFor(key, chosen, entry);
    const chosenIds = new Set((chosen ?? []).map((target) => target.linkId));
    const visibleTargets = targets.filter((target) => !target.shadowedByRoster || chosenIds.has(target.linkId));
    // The shared audience controls (ruling 2): who this comment goes to (one
    // or several), and the durable Add and Remove. The compact panel opens
    // them from its recipient control; the full panel from "Thread recipients".
    const audience = entry && members ? (
      <CommentMembershipChecklist
        projectManagerLinkId={delivery?.projectManagerLinkId ?? null}
        members={members}
        others={visibleTargets.filter((target) => !members.includes(target))}
        value={value ?? (entry.membershipKnown ? [] : undefined)}
        busy={unknownMembers}
        unknown={membersNote}
        onChange={choose}
        onSaveOnly={() => choose([])}
        onAdd={(target) => addToThread(entry, target)}
        onRemove={(target) => {
          const row = entry.recipients.find((recipient) => sameRecipient(recipient, target.recipient));
          if (row) void threads.removeFromThread(entry.thread.id, row.id, target.label);
        }}
      />
    ) : (
      <>
        {/* A thread with no recipient: adding someone is also its own explicit action, on that agent's row. */}
        <CommentTargetChecklist
          targets={visibleTargets.length ? visibleTargets : rosterTargets}
          projectManagerLinkId={delivery?.projectManagerLinkId ?? null}
          value={value}
          onChange={choose}
          onAdd={entry && !delivery.fileOwnerOnly && visibleTargets.length > 0 ? (target) => addToThread(entry, target) : undefined}
          addBusy={entry && !delivery.fileOwnerOnly ? !entry.membershipKnown : false}
        />
      </>
    );
    const who = chosen === undefined ? "" : chosen.length ? namesOf(chosen) : SAVE_ONLY_OPTION;
    if (!compact) {
      // One recipient per comment in the select (several chosen: shown as the group);
      // the shared audience controls beside it.
      return (
        <>
          <CommentTargetPicker
            targets={members ?? (visibleTargets.length ? visibleTargets : rosterTargets)}
            value={chosen === undefined ? undefined : chosen[0]?.linkId ?? ""}
            groupLabel={chosen && chosen.length > 1 ? namesOf(chosen) : null}
            onChange={(linkId) => choose(linkId ? [linkId] : [])}
          />
          {!delivery.fileOwnerOnly ? <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="lens-comments-recipient-control"
                aria-label={who ? `Thread recipients: ${who}` : "Thread recipients"}
                title="Thread recipients"
              >
                <Users aria-hidden="true" className="lens-comments-mark-icon" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" aria-label="Thread recipients">{audience}</PopoverContent>
          </Popover> : null}
        </>
      );
    }
    // The compact panel (file and document comments, task discussions): the
    // control shows who it goes to and opens the picker as a checklist.
    const suggestions = entry ? suggestionsOf(entry, chosen) : [];
    return (
      <>
        {entry ? suggestions.map(({ target, why }) => (
          <Button
            key={`${identityKey(target.recipient)}\u0000${why}`}
            variant="ghost"
            size="xs"
            className="lens-comments-suggestion"
            aria-label={`Add ${target.label} to thread (${why})`}
            // The destination and its source, before Add (an unverified match names both).
            title={`${joinsThreadText(target.label)} (${why}: ${target.label} at ${target.recipient.source})`}
            data-source={target.recipient.source}
            onClick={() => addToThread(entry, target)}
          >
            <UserPlus aria-hidden="true" className="lens-comments-mark-icon" />
            {/* The avatar of the exact identity (source and agent), so a namesake looks different. */}
            <Identicon seed={identityKey(target.recipient)} className="lens-comments-avatar" />
            {marks ? null : <span>{target.label}</span>}
          </Button>
        )) : null}
        <Popover>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="lens-comments-recipient-control"
              aria-label={who ? `Change recipient: ${who}` : "Change recipient"}
              title={who ? `${SEND_TO_LABEL} ${who}` : "Change recipient"}
            >
              <CommentRecipientsFace targets={chosen} />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="Change recipient">{audience}</PopoverContent>
        </Popover>
      </>
    );
  };
  // Names are on the Send button (marks included). A send that also adds
  // someone to the thread says so on the button itself, "Add <name> to thread
  // and send" (ruling 1, Bravo 2026-11-24): a hover is not consent to a lasting
  // registration.
  const composerLabels = (base: string, decision: Decision) => {
    const chosen = decision.targets;
    const names = chosen?.length ? namesOf(chosen) : null;
    const joinNames = decision.joins?.length ? namesOf(decision.joins) : names;
    const adds = names && decision.registers
      ? decision.joins?.length && decision.joins.length < (chosen?.length ?? 0)
        ? `Add ${joinNames} to thread and send to ${names}`
        : `Add ${names} to thread and send`
      : null;
    const sendTitle = adds ? `${joinsThreadText(joinNames!)}.` : undefined;
    if (!compact) {
      if (adds) {
        return {
          sendText: adds,
          sendMark: <UserPlus aria-hidden="true" className="lens-comments-mark-icon" />,
          sendLabel: `${adds} (${base})`,
          targetFirst: true,
          sendTitle,
        };
      }
      return { sendLabel: names ? `${base} to ${names}` : base, sendTitle };
    }
    const sendText = adds ?? (names ? `Send to ${names}` : chosen ? "Save comment" : "Send");
    if (marks) {
      return {
        sendText: names ? sendText : chosen ? "Save" : "Send",
        sendMark: adds
          ? <UserPlus aria-hidden="true" className="lens-comments-mark-icon" />
          : names ? <Send aria-hidden="true" className="lens-comments-mark-icon" /> : null,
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
  const newDecision = decide(newKey, null);
  const newTarget = newDecision.targets;

  const edit = useCallback((key: string, text: string) => {
    setDrafts((current) => editCommentDraft(current, key, text));
    setAcks((current) => (key in current ? withoutKey(current, key) : current));
    // A mention edited out of the text (Backspace, select-all and retype, the chip's ×)
    // takes the recipient it added out of Send to; hand-made picks stay.
    const mentioned = mentionPicksRef.current[key];
    if (mentioned) {
      const gone = mentioned.added.filter((id) => {
        const target = allTargetsRef.current.find((candidate) => candidate.linkId === id);
        return !target || !isMentioned(text, target.label);
      });
      if (gone.length) dropMentionPicks(key, gone);
    }
  }, [dropMentionPicks, setDrafts]);

  // Saved, and (with a target) handed on to be sent: the row shows the send.
  const acknowledge = (key: string, entry: CommentEntryView | null, sending: boolean) => {
    const text = entry
      ? sending
        ? `Saved as ${entry.alias}.`
        : `Saved as ${entry.alias}. Not sent to an agent yet.`
      : NOT_SENT_TOOLTIP;
    setAcks((current) => ({ ...current, [key]: text }));
  };

  const sendTo = async (entry: CommentThreadState, chosen: ComposerTarget) => {
    const { thread } = entry;
    const key = commentDraftKey(identity, thread.id);
    const body = readCommentDraft(drafts, key);
    if (!body.trim() || chosen === undefined) return;
    const intent = sendIntent.capture();
    // Registered recipients are sent through their rows: a send never changes membership.
    const result = await threads.appendTo(
      thread.id,
      body,
      chosen.length && delivery ? { targets: chosen, delivery, registered: registeredOf(entry), ...roster } : undefined,
    );
    sendIntent.settle(intent, result);
    setDrafts((current) => settleCommentDraft(current, key, body, result.ok ? "saved" : "failed"));
    // The choice belonged to that draft: the next one starts from the default again.
    if (result.ok) setChoices((current) => (key in current ? withoutKey(current, key) : current));
    if (result.ok && key in mentionPicksRef.current) {
      mentionPicksRef.current = withoutKey(mentionPicksRef.current, key);
      setMentionPicks(mentionPicksRef.current);
    }
    if (result.ok) acknowledge(key, result.entry, chosen.length > 0);
  };

  // `chosen`: Save only from the composer's own action ([]), else who the draft goes to.
  const sendNew = async (chosen: ComposerTarget = newTarget) => {
    const body = readCommentDraft(drafts, newKey);
    // The host's refusal as of this render: checked again at the moment of saving.
    if (!body.trim() || chosen === undefined || newThreadBlocked || checkingNew) return;
    // The CLICK's authority, audience and owner, taken BEFORE any await (the
    // host's preflight check included): after each await they are checked
    // again, and a stale intent opens, appends, adds and sends nothing; the
    // draft stays and a fresh click is needed.
    const click = threads.captureClick();
    const audience = chosen.map((target) => identityKey(target.recipient));
    const ownerAtStart = owner;
    const keyAtStart = newKey;
    const stale = (): string | null => {
      const now = latestRef.current;
      if (now.owner !== ownerAtStart || now.newKey !== keyAtStart || now.blocked) return "";
      if (!click || !click.live()) return STALE_CLICK;
      // The exact targets chosen are still linked (or live on the roster), as those identities.
      const linked = new Set(allTargetsRef.current.map((target) => identityKey(target.recipient)));
      if (audience.some((key) => !linked.has(key))) return CHOOSE_AGAIN;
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
    const result = await threads.startThread(body, chosen.length && delivery ? { targets: chosen, delivery, ...roster } : undefined, click);
    sendIntent.settle(intent, result);
    if (compact && result.threadId) {
      const id = result.threadId;
      setReplyThreads((previous) => ({ ...previous, [local]: id }));
    }
    if (result.ok) {
      const threadKey = commentDraftKey(identity, result.threadId);
      setDrafts((current) => settleCommentDraft(current, newKey, body, "saved"));
      setChoices((current) => (newKey in current ? withoutKey(current, newKey) : current));
      if (newKey in mentionPicksRef.current) {
        mentionPicksRef.current = withoutKey(mentionPicksRef.current, newKey);
        setMentionPicks(mentionPicksRef.current);
      }
      acknowledge(threadKey, result.entry, chosen.length > 0);
      setComposingNew((current) => (current === local ? null : current));
      focus.request(threadKey);
      return;
    }
    if (result.threadId) {
      // The thread exists but its first comment was not saved: the text
      // moves to that thread, where it can be sent again.
      const threadKey = commentDraftKey(identity, result.threadId);
      setDrafts((current) => settleCommentDraft(current, newKey, body, "failed", threadKey));
      // Its explicit recipients (an explicit Save only included) move with it:
      // the retry is checked against them again, never given a default.
      setChoices((current) => (newKey in current
        ? { ...withoutKey(current, newKey), [threadKey]: current[newKey]! }
        : current));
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
    const decision = decide(key, entry);
    const target = decision.targets;
    // A saved row is sent to the thread's registered recipients through
    // their rows; on a thread with no recipient (membership known), to the
    // default (it registers them). Unknown membership offers nothing: no
    // shortcut on it.
    const members = entry.membershipKnown && !entry.recipientsError ? membersOf(entry) : null;
    // No recipient yet: the draft's default or explicit choice (it joins).
    const firstRecipients = members && entry.recipients.length === 0 ? target ?? [] : [];
    const sendTargets = members === null ? [] : members.length
      ? members.map(({ target: member, rowId }) => ({
          target: member,
          // A registered member's first send of this comment: a NEW admission, with the exact chosen link.
          request: { kind: "member" as const, threadRecipientId: rowId, target: member },
        }))
      : firstRecipients.map((first) => ({ target: first, request: { kind: "target" as const, target: first } }));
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
          ref={focus.register(key)}
          label={`Comment on ${thread.alias}`}
          {...composerLabels(`Send comment on ${thread.alias}`, decision)}
          value={readCommentDraft(drafts, key)}
          busy={entry.busy !== null || target === undefined}
          acknowledgement={acks[key] ?? null}
          onChange={(text) => {
            if (compact && replyThreads[local] !== thread.id) selectReply(thread.id);
            edit(key, text);
          }}
          onSend={() => void sendTo(entry, target)}
          onSaveOnly={target === undefined ? () => void sendTo(entry, []) : undefined}
          saveOnlyBusy={entry.busy !== null}
          target={picker(key, target, entry)}
          mentions={mentionsFor(key, decision, entry)}
          note={staleChoice(key) ? CHOOSE_AGAIN : decision.note ?? deliveryNote}
        />
      ) : storeRefused ? (
        <CommentKeptDraft text={readCommentDraft(drafts, key)} />
      ) : null;
    const canAct = canWrite && open && (!deliveryOn || members !== null);
    const entryDelivery =
      (deliveryOn && delivery) || renderDraftOwnerPicker
        ? (comment: CommentEntryView) => (
            <CommentDeliveryNote
              entry={comment}
              controls={{
                nameForRecipient,
                sendingTo: entry.sending[comment.id] ?? null,
                notice: entry.deliveryNotices[comment.id] ?? null,
                sendTargets: deliveryOn && delivery ? sendTargets : [],
                canAct,
                onDeliver: (request) => {
                  if (deliveryOn && delivery) {
                    void threads.deliver(thread.id, comment.id, request, delivery, roster);
                  }
                },
                ...(deliveryOn && delivery && typeof port?.resetDelivery === "function"
                  ? {
                      retargetTargets: allTargets,
                      onResetDelivery: (entryId, options) => {
                        void threads.resetDelivery(thread.id, entryId, options);
                      },
                      onRetargetDelivery: (entryId, nextTarget, options) => {
                        void threads.retargetDelivery(thread.id, entryId, nextTarget, delivery, roster, options);
                      },
                    }
                  : {}),
                draftOwnerPicker: canAct ? renderDraftOwnerPicker?.() : undefined,
                recipientNotices: entry.recipientNotices[comment.id],
              }}
            />
          )
        : undefined;
    return (
      <li key={thread.id} className="lens-comments-thread-item" data-thread-id={thread.id}>
        <CommentThreadCard
          preview={compact}
          initiallyExpanded={entry === initial}
          openRequest={entry === initial ? threadOpenRequest : undefined}
          previewActions={compact && canWrite ? <>{threadAction}{index === 0 && newThreadAction}</> : undefined}
          thread={thread}
          entries={entry.entries}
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
        adds: Boolean(chosen?.length && decision.registers),
        saves: chosen !== undefined && chosen.length === 0,
        // Recipient-aware in both (A-136): "Comment or ask <who> about this", else "Write a comment".
        placeholder: tight ? "Comment" : labels.placeholder ?? (isNew ? "Write a comment" : "Reply"),
      };
    };
    const renderCardThread = (entry: CommentThreadState) => {
      const { thread } = entry;
      const key = commentDraftKey(identity, thread.id);
      const decision = decide(key, entry);
      const target = decision.targets;
      const members = entry.membershipKnown && !entry.recipientsError ? membersOf(entry) : null;
      const firstRecipients = members && entry.recipients.length === 0 ? target ?? [] : [];
      const sendTargets = members === null ? [] : members.length
        ? members.map(({ target: member, rowId }) => ({
            target: member,
            request: { kind: "member" as const, threadRecipientId: rowId, target: member },
          }))
        : firstRecipients.map((first) => ({ target: first, request: { kind: "target" as const, target: first } }));
      const open = thread.state === "open" || (subject.kind === "decision" && thread.closedReason === "decision decided" && !subjectClosed);
      const canAct = canWrite && open && (!deliveryOn || members !== null);
      const addressed = Boolean(initialThreadRef && initial?.thread.id === thread.id);
      const all = addressed || earlierShown[thread.id] === true;
      const latest = all ? entry.entries : entry.entries.slice(-2);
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
      const entryDelivery = (deliveryOn && delivery) || renderDraftOwnerPicker
        ? (comment: CommentEntryView) => (
            <CommentDeliveryNote
              entry={comment}
              controls={{
                nameForRecipient,
                sendingTo: entry.sending[comment.id] ?? null,
                notice: entry.deliveryNotices[comment.id] ?? null,
                sendTargets: deliveryOn && delivery ? sendTargets : [],
                canAct,
                onDeliver: (request) => {
                  if (deliveryOn && delivery) {
                    void threads.deliver(thread.id, comment.id, request, delivery, roster);
                  }
                },
                ...(deliveryOn && delivery && typeof port?.resetDelivery === "function"
                  ? {
                      retargetTargets: allTargets,
                      onResetDelivery: (entryId, options) => {
                        void threads.resetDelivery(thread.id, entryId, options);
                      },
                      onRetargetDelivery: (entryId, nextTarget, options) => {
                        void threads.retargetDelivery(thread.id, entryId, nextTarget, delivery, roster, options);
                      },
                    }
                  : {}),
                draftOwnerPicker: canAct ? renderDraftOwnerPicker?.() : undefined,
                recipientNotices: entry.recipientNotices[comment.id],
              }}
            />
          )
        : undefined;
      const replying = canWrite && open && !showNewComposer;
      return (
          <article className="lens-comments-card-thread" data-state={thread.state} aria-label={`Comment thread ${thread.alias}`}>
            <div className="lens-comments-card-head">
              <span className="lens-comments-card-label">Discussion</span>
              <span className="lens-comments-card-count" title={`Comment thread ${thread.alias}`}>{thread.alias}</span>
              <span className="lens-comments-card-count" title={commentCountLabel(thread.entryCount)}>{thread.entryCount}</span>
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
            {latest.length ? (
              <CommentThreadScope thread={thread}>
                <ol className="lens-comments-card-entries">
                  {latest.map((comment) => (
                    <CommentCardEntry
                      key={comment.id}
                      entry={comment}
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
              label={`Comment on ${thread.alias}`}
              {...replyLabels(`Send comment on ${thread.alias}`, decision, false)}
              value={readCommentDraft(drafts, key)}
              busy={entry.busy !== null || target === undefined}
              acknowledgement={acks[key] ?? null}
              onChange={(text) => {
                if (replyThreads[local] !== thread.id) selectReply(thread.id);
                edit(key, text);
              }}
              onSend={() => void sendTo(entry, target)}
              onSaveOnly={target === undefined ? () => void sendTo(entry, []) : undefined}
              saveOnlyBusy={entry.busy !== null}
              target={picker(key, target, entry)}
              mentions={mentionsFor(key, decision, entry)}
              note={staleChoice(key) ? CHOOSE_AGAIN : decision.note ?? deliveryNote}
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
        {shown ? renderCardThread(shown) : null}
        {showNewComposer ? (
          <CommentReplyLine
            ref={focus.register(newKey)}
            label={visibleThreads.length ? "First comment of a new comment thread" : "Start a comment thread"}
            {...replyLabels("Send first comment of a new comment thread", newDecision, true)}
            value={readCommentDraft(drafts, newKey)}
            busy={state.openingThread || newTarget === undefined || Boolean(newThreadBlocked) || checkingNew}
            acknowledgement={null}
            onChange={(text) => {
              setComposingNew(local);
              edit(newKey, text);
            }}
            onSend={() => void sendNew()}
            onSaveOnly={newTarget === undefined ? () => void sendNew([]) : undefined}
            saveOnlyBusy={state.openingThread || Boolean(newThreadBlocked) || checkingNew}
            target={picker(newKey, newTarget, null)}
            mentions={mentionsFor(newKey, newDecision, null)}
            note={newThreadBlocked || (newRefusal?.key === newKey ? newRefusal.reason : null) || (staleChoice(newKey) ? CHOOSE_AGAIN : deliveryNote)}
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
            ref={focus.register(newKey)}
            label={visibleThreads.length ? "First comment of a new comment thread" : "Start a comment thread"}
            {...composerLabels("Send first comment of a new comment thread", newDecision)}
            value={readCommentDraft(drafts, newKey)}
            busy={state.openingThread || newTarget === undefined || Boolean(newThreadBlocked) || checkingNew}
            acknowledgement={null}
            onChange={(text) => {
              if (compact) setComposingNew(local);
              edit(newKey, text);
            }}
            onSend={() => void sendNew()}
            onSaveOnly={newTarget === undefined ? () => void sendNew([]) : undefined}
            saveOnlyBusy={state.openingThread || Boolean(newThreadBlocked) || checkingNew}
            target={picker(newKey, newTarget, null)}
            mentions={mentionsFor(newKey, newDecision, null)}
            note={newThreadBlocked || (newRefusal?.key === newKey ? newRefusal.reason : null) || (staleChoice(newKey) ? CHOOSE_AGAIN : deliveryNote)}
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
