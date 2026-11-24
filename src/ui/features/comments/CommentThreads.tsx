import "./comment-threads.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { CircleCheck, MessageSquarePlus, Send, UserPlus } from "lucide-react";
import { Button, Identicon, Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import type {
  CommentEntryView,
  CommentRecipientInput,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import {
  NO_DRAFTS,
  commentDraftKey,
  editCommentDraft,
  readCommentDraft,
  settleCommentDraft,
  type CommentDrafts,
} from "./commentDrafts";
import { NOT_SENT_TOOLTIP, SAVE_ONLY_OPTION, SEND_TO_LABEL, unavailableText } from "./commentFormat";
import {
  CommentComposer,
  CommentDeliveryNote,
  CommentKeptDraft,
  CommentAddToThread,
  CommentMembershipChecklist,
  CommentMarksProvider,
  CommentNoticeLine,
  CommentStoreAnnouncer,
  CommentStoreReadOnly,
  CommentSubjectChip,
  CommentRecipientsFace,
  CommentTargetChecklist,
  CommentTargetPicker,
  CommentThreadCard,
  CommentUnavailableLine,
  focusWithRing,
  joinsThreadText,
  useFocusRequest,
  type ExplainButtonHandle,
} from "./CommentThreadParts";
import { CommentThreadsBoundary } from "./commentThreadsBoundary";
import { markTaskDiscussionSeen } from "./taskDiscussionSeen";
import { useInitialCommentThread } from "./TaskDiscussionMark";
import {
  sameRecipient,
  useCommentThreads,
  type CommentThreadState,
  type CommentWriteResult,
} from "./useCommentThreads";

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
  /** Fold existing conversations into one-line previews with a single composer. */
  presentation?: "full" | "discussion";
  /**
   * Marks density for a narrow side panel: counts, avatars and icons in
   * place of the words they repeat; each word stays as hover and
   * screen-reader text.
   */
  marks?: boolean;
  /** Discussion alias to expand and select when this panel opens. */
  initialThreadRef?: string;
  /**
   * Show only these of the subject's threads (the Files reader shows one section's
   * threads of a file). The new-thread composer opens when none is shown.
   */
  threadFilter?: (thread: CommentThreadView) => boolean;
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

/** An explicitly chosen agent is no longer linked: the draft waits for a new choice. */
const CHOOSE_AGAIN = "An agent you chose is no longer linked to this project. Choose who it goes to again.";
/** Several registered recipients: each comment names who it goes to (no group send by default). */
const CHOOSE_SEVERAL = "Several agents are on this thread. Choose who this comment goes to.";
/** Who the thread goes to could not be read: never "no one", so never a default. */
const UNKNOWN_READ = "Lens could not read who this thread goes to. Save only, or try again.";
/** The thread's recipients are not linked to this project: no substitute. */
const NOT_LINKED_HERE = "The agents on this thread are not linked to this project.";

/** One recipient identity as a key. */
function identityKey(recipient: CommentRecipientInput): string {
  return [recipient.projectId, recipient.kind, recipient.source, recipient.targetId].join("\u0000");
}

/** "trisha", "trisha and ray", "trisha, ray and bob". */
function namesOf(targets: readonly CommentDeliveryTarget[]): string {
  const names = targets.map((target) => target.label);
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Comment threads about one subject (C40). Everything goes through the
 * comments port; nothing here is sent anywhere.
 */
export function CommentThreads(props: CommentThreadsProps) {
  return (
    <CommentMarksProvider value={props.marks ?? false}>
      <CommentThreadsBoundary label={props.label}>
        <CommentThreadsPanel {...props} />
      </CommentThreadsBoundary>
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
  marks = false,
  initialThreadRef,
  threadFilter,
  scope,
  newThreadBlocked = null,
  checkBeforeNew,
  composeRequest = null,
}: CommentThreadsProps) {
  const runtimePort = useRuntimeCommentsPort();
  const port = givenPort === undefined ? runtimePort : givenPort;
  const threads = useCommentThreads(port, subject);
  const { identity, state } = threads;
  // Per-scope UI state: a new thread's draft, the selected reply thread and
  // an open new-thread composer belong to one part of the subject.
  const local = scope ? `${identity}#${scope}` : identity;
  const visibleThreads = useMemo(
    () => (threadFilter ? state.threads.filter((entry) => threadFilter(entry.thread)) : state.threads),
    [state.threads, threadFilter],
  );
  const [drafts, setDrafts] = useState<CommentDrafts>(NO_DRAFTS);
  const [acks, setAcks] = useState<Readonly<Record<string, string>>>({});
  const [composingNew, setComposingNew] = useState<string | null>(null);
  const compact = presentation === "discussion";
  const [replyThreads, setReplyThreads] = useState<Readonly<Record<string, string>>>({});
  const selectReply = (id: string) => {
    setReplyThreads((previous) => ({ ...previous, [local]: id }));
    setComposingNew((previous) => previous === local ? null : previous);
  };
  // The person's explicit targets per draft key: link ids, or [] to save only.
  const [choices, setChoices] = useState<Readonly<Record<string, readonly string[]>>>({});

  const unavailable = Boolean(unavailableReason) || state.unavailable;
  // A refused comment store (latched in the hook, which also refuses these
  // actions itself): no write and no older page until it recovers.
  const storeRefused = state.storeUnavailable;
  // While read-only, a focus request is retired rather than kept for later.
  const focus = useFocusRequest(storeRefused === null);
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const infoRef = useRef<ExplainButtonHandle>(null);
  // The actual owner, as the hook owns it: this port instance and this
  // subject. A new port on the same subject is a new owner.
  const owner = useMemo<PanelOwner>(() => ({ port, identity }), [port, identity]);
  const sendIntent = useSendIntent(panelRef, owner);
  useReadOnlyFocus({ latched: storeRefused !== null, owner, panelRef, titleRef, infoRef, sendIntent });
  const canPage = storeRefused === null;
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
  const selectedId = replyThreads[local] ?? initial?.thread.id;
  // While paging to a requested thread, keep the composer off other threads.
  const replyThread = selectedId || requestedThread
    ? visibleThreads.find((entry) => entry.thread.id === selectedId)
    : visibleThreads.find((entry) => entry.thread.state === "open");
  // Each fresh action decides the new-thread composer (see `composeRequest`).
  useEffect(() => {
    if (!composeRequest) return;
    if (composeRequest.create) setComposingNew(local);
    else setComposingNew((current) => (current === local ? null : current));
  }, [composeRequest, local]);
  const showNewComposer =
    canWrite &&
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
  const nameForRecipient = (recipient: CommentRecipientInput) =>
    delivery?.targets.find((candidate) => sameRecipient(candidate.recipient, recipient))?.label
    ?? delivery?.storedRecipientLabel?.(recipient) ?? "Agent";
  const projectManager = targets.find((target) => target.linkId === delivery?.projectManagerLinkId);
  const assignee = targets.find((target) => target.linkId === delivery?.assigneeLinkId);
  // The roster as last rendered: a suggestion pressed later is checked against it.
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const linkedTarget = (recipient: CommentRecipientInput) =>
    targets.find((target) => sameRecipient(target.recipient, recipient)) ?? null;
  /** The thread's registered recipients that are linked here, with their rows. */
  const membersOf = (entry: CommentThreadState) =>
    entry.recipients.flatMap((row) => {
      const target = linkedTarget(row);
      return target ? [{ target, rowId: row.id }] : [];
    });
  /** Removed from this thread and not added back: out of every default on it. */
  const removedFrom = (entry: CommentThreadState, target: CommentDeliveryTarget) =>
    entry.removedRecipients.some((row) => sameRecipient(row, target.recipient))
    && !entry.recipients.some((row) => sameRecipient(row, target.recipient));
  // Who a draft goes to (C40 as on b2dfeeb7, the explicit-choice cut, Bob
  // 2026-11-24): the person's explicit choice (on a thread, among its
  // registered recipients: a subset changes no membership; Save only always);
  // else the thread's ONE registered recipient; several: a choice, never a
  // group send or a substitute; none, with membership KNOWN: the project
  // manager, then the assignee (not removed from it; the send registers them
  // and says so), else Save only. Unknown or failed membership is never
  // "none": nothing automatic. A new thread: the choice, else the manager,
  // then the assignee, else Save only.
  type Decision = { targets: ComposerTarget; note: string | null; registers: boolean };
  const decide = (key: string, entry: CommentThreadState | null): Decision => {
    const choice = choices[key];
    const waiting: Decision = { targets: undefined, note: null, registers: false };
    if (choice?.length === 0) return { targets: [], note: null, registers: false };
    if (deliveryOn && delivery.loading) return waiting;
    if (!entry) {
      if (choice) {
        const picked = targets.filter((target) => choice.includes(target.linkId));
        return picked.length === choice.length
          ? { targets: picked, note: null, registers: true }
          : { targets: undefined, note: CHOOSE_AGAIN, registers: false };
      }
      const fallback = projectManager ?? assignee;
      return fallback ? { targets: [fallback], note: null, registers: true } : { targets: [], note: null, registers: false };
    }
    if (entry.recipientsError) return { targets: undefined, note: UNKNOWN_READ, registers: false };
    if (!entry.recipientsLoaded || !entry.membershipKnown) return waiting;
    const members = membersOf(entry);
    // A thread with no recipient (known) is chosen for like a new thread: the
    // chosen agent becomes its first recipient, and the button says so (Pin
    // A's saved comment sent to an exactly chosen agent included).
    if (choice && entry.recipients.length === 0) {
      const picked = targets.filter((target) => choice.includes(target.linkId));
      return picked.length === choice.length
        ? { targets: picked, note: null, registers: true }
        : { targets: undefined, note: CHOOSE_AGAIN, registers: false };
    }
    if (choice) {
      const picked = members.filter((member) => choice.includes(member.target.linkId)).map((member) => member.target);
      return picked.length === choice.length
        ? { targets: picked, note: null, registers: false }
        : { targets: undefined, note: CHOOSE_AGAIN, registers: false };
    }
    if (members.length === 1) return { targets: [members[0]!.target], note: null, registers: false };
    if (members.length > 1) return { targets: undefined, note: CHOOSE_SEVERAL, registers: false };
    if (entry.recipients.length > 0) return { targets: [], note: NOT_LINKED_HERE, registers: false };
    const fallback = [projectManager, assignee].find((target) => target && !removedFrom(entry, target));
    return fallback ? { targets: [fallback], note: null, registers: true } : { targets: [], note: null, registers: false };
  };
  /** link id → thread recipient row, for the thread's registered recipients (sent through their rows). */
  const registeredOf = (entry: CommentThreadState | null): Record<string, string> =>
    entry ? Object.fromEntries(membersOf(entry).map((member) => [member.target.linkId, member.rowId])) : {};
  // Suggestions (Bob 2026-11-24): an Add chip, bound to the exact linked
  // identity, from authorised source data only: an agent that replied here
  // (relay or reply door: "replied here"; a script reply only names someone:
  // "suggested from reply name"), the recipients of the newest other thread
  // here, and the agent of the last accepted send. Missing, ambiguous (a
  // namesake) or unlinked: no chip. A chip adds; it never sends.
  type Suggestion = { target: CommentDeliveryTarget; why: string };
  const suggestionsOf = (entry: CommentThreadState): Suggestion[] => {
    if (!entry.membershipKnown || entry.recipientsError) return [];
    const taken = new Set(membersOf(entry).map((member) => member.target.linkId));
    const found = new Map<string, Suggestion>();
    const offer = (target: CommentDeliveryTarget | null | undefined, why: string) => {
      if (!target || taken.has(target.linkId) || found.has(target.linkId) || removedFrom(entry, target)) return;
      found.set(target.linkId, { target, why });
    };
    for (const replier of entry.repliers) {
      const matches = replier.via === "script"
        ? targets.filter((target) => target.label === replier.authorId)
        : targets.filter((target) => target.recipient.targetId === replier.authorId);
      if (matches.length === 1) offer(matches[0], replier.via === "script" ? "suggested from reply name" : "replied here");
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
      && choice.some((linkId) => !targets.some((target) => target.linkId === linkId)));
  };
  /** The checklist's ticks: the choice's agents still linked (a stale choice stays editable). */
  const pickerValueFor = (key: string, chosen: ComposerTarget): readonly string[] | undefined => {
    if (staleChoice(key)) return (choices[key] ?? []).filter((linkId) => targets.some((target) => target.linkId === linkId));
    return chosen?.map((target) => target.linkId);
  };
  const picker = (key: string, chosen: ComposerTarget, entry: CommentThreadState | null) => {
    // A stale choice keeps the control (even with no agent left), so it can be changed or made Save only.
    if (!deliveryOn || (!targets.length && !delivery.loading && !staleChoice(key))) return null;
    const choose = (linkIds: readonly string[]) => setChoices((current) => ({ ...current, [key]: linkIds }));
    // On a thread with recipients, this comment is for some of them; on a
    // new thread or one with no recipient, any linked agent (it joins).
    // While who the thread goes to is not known, there is no one to pick.
    const members = !entry ? null
      : !entry.membershipKnown || entry.recipientsError ? []
        : entry.recipients.length > 0 ? membersOf(entry).map((member) => member.target) : null;
    if (!compact) {
      return (
        <CommentTargetPicker
          targets={members ?? targets}
          value={chosen === undefined ? undefined : chosen[0]?.linkId ?? ""}
          onChange={(linkId) => choose(linkId ? [linkId] : [])}
        />
      );
    }
    // The compact panel (file and document comments, task discussions): the
    // control shows who it goes to and opens the picker as a checklist.
    const who = chosen === undefined ? "" : chosen.length ? namesOf(chosen) : SAVE_ONLY_OPTION;
    const suggestions = entry ? suggestionsOf(entry) : [];
    return (
      <>
        {entry ? suggestions.map(({ target, why }) => (
          <Button
            key={`${identityKey(target.recipient)}\u0000${why}`}
            variant="ghost"
            size="xs"
            className="lens-comments-suggestion"
            aria-label={`Add ${target.label} to thread (${why})`}
            title={`${joinsThreadText(target.label)} (${why})`}
            onClick={() => addToThread(entry, target)}
          >
            <UserPlus aria-hidden="true" className="lens-comments-mark-icon" />
            <Identicon seed={target.recipient.targetId} className="lens-comments-avatar" />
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
          <PopoverContent align="start" aria-label="Change recipient">
            {entry && members ? (
              <CommentMembershipChecklist
                members={members}
                others={targets.filter((target) => !members.includes(target))}
                value={pickerValueFor(key, chosen) ?? (entry.membershipKnown ? [] : undefined)}
                busy={!entry.membershipKnown || Boolean(entry.recipientsError)}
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
                <CommentTargetChecklist
                  targets={targets}
                  projectManagerLinkId={delivery?.projectManagerLinkId ?? null}
                  value={pickerValueFor(key, chosen)}
                  onChange={choose}
                />
                {/* A thread with no recipient: adding someone is also its own explicit action. */}
                {entry ? (
                  <CommentAddToThread
                    targets={targets}
                    busy={!entry.membershipKnown}
                    onAdd={(target) => addToThread(entry, target)}
                  />
                ) : null}
              </>
            )}
          </PopoverContent>
        </Popover>
      </>
    );
  };
  // Names are on the Send button (marks included); a send that also
  // registers someone says so on hover: it is durable.
  const composerLabels = (base: string, decision: Decision) => {
    const chosen = decision.targets;
    const names = chosen?.length ? namesOf(chosen) : null;
    const sendTitle = names && decision.registers ? `${joinsThreadText(names)}.` : undefined;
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
  const deliveryNote = deliveryOn && !delivery.loading && !targets.length ? delivery.unavailableReason : null;
  const newDecision = decide(newKey, null);
  const newTarget = newDecision.targets;

  const edit = useCallback((key: string, text: string) => {
    setDrafts((current) => editCommentDraft(current, key, text));
    setAcks((current) => (key in current ? withoutKey(current, key) : current));
  }, []);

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
      chosen.length && delivery ? { targets: chosen, delivery, registered: registeredOf(entry) } : undefined,
    );
    sendIntent.settle(intent, result);
    setDrafts((current) => settleCommentDraft(current, key, body, result.ok ? "saved" : "failed"));
    // The choice belonged to that draft: the next one starts from the default again.
    if (result.ok) setChoices((current) => (key in current ? withoutKey(current, key) : current));
    if (result.ok) acknowledge(key, result.entry, chosen.length > 0);
  };

  const sendNew = async () => {
    const body = readCommentDraft(drafts, newKey);
    // The host's refusal as of this render: checked again at the moment of saving.
    if (!body.trim() || newTarget === undefined || newThreadBlocked || checkingNew) return;
    if (checkBeforeNew) {
      // A fresh check of what the thread is about, before anything is written.
      // Its answer counts only if the panel is still on the same owner and
      // selection when it arrives; either way the draft stays until saved.
      const ownerAtStart = owner;
      const keyAtStart = newKey;
      setCheckingNew(true);
      let reason: string | null;
      try {
        reason = await checkBeforeNew();
      } catch {
        reason = "Lens could not check what this comment is about. Try again.";
      } finally {
        setCheckingNew(false);
      }
      const now = latestRef.current;
      if (now.owner !== ownerAtStart || now.newKey !== keyAtStart || now.blocked) return;
      setNewRefusal(reason ? { key: keyAtStart, reason } : null);
      if (reason) return;
    }
    const intent = sendIntent.capture();
    const result = await threads.startThread(body, newTarget.length && delivery ? { targets: newTarget, delivery } : undefined);
    sendIntent.settle(intent, result);
    if (compact && result.threadId) {
      const id = result.threadId;
      setReplyThreads((previous) => ({ ...previous, [local]: id }));
    }
    if (result.ok) {
      const threadKey = commentDraftKey(identity, result.threadId);
      setDrafts((current) => settleCommentDraft(current, newKey, body, "saved"));
      setChoices((current) => (newKey in current ? withoutKey(current, newKey) : current));
      acknowledge(threadKey, result.entry, newTarget.length > 0);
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

  const newThreadAction = canWrite && visibleThreads.length > 0 && composingNew !== local ? (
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
          request: { kind: "retry" as const, threadRecipientId: rowId, label: member.label, displayLabel: member.label },
        }))
      : firstRecipients.map((first) => ({ target: first, request: { kind: "target" as const, target: first } }));
    const open = thread.state === "open";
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
      canWrite && open && (!compact || active) ? (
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
          target={picker(key, target, entry)}
          note={staleChoice(key) ? CHOOSE_AGAIN : decision.note ?? deliveryNote}
        />
      ) : storeRefused ? (
        <CommentKeptDraft text={readCommentDraft(drafts, key)} />
      ) : null;
    const canAct = canWrite && open && members !== null;
    const entryDelivery =
      deliveryOn && delivery
        ? (comment: CommentEntryView) => (
            <CommentDeliveryNote
              entry={comment}
              controls={{
                nameForRecipient,
                sendingTo: entry.sending[comment.id] ?? null,
                notice: entry.deliveryNotices[comment.id] ?? null,
                sendTargets,
                canAct,
                onDeliver: (request) => void threads.deliver(thread.id, comment.id, request, delivery),
              }}
            />
          )
        : undefined;
    return (
      <li key={thread.id} className="lens-comments-thread-item">
        <CommentThreadCard
          preview={compact}
          initiallyExpanded={entry === initial}
          previewActions={compact && canWrite ? <>{threadAction}{index === 0 && newThreadAction}</> : undefined}
          thread={thread}
          entries={entry.entries}
          recipients={entry.recipients.map((recipient) => ({ ...recipient, label: nameForRecipient(recipient) }))}
          recipientsError={entry.recipientsError}
          error={entry.error}
          actions={<>
            {compact && canWrite && open && !active && (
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
            target={picker(newKey, newTarget, null)}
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
      {state.phase === "ready" && !visibleThreads.length && !state.loadError && !canWrite && !storeRefused ? (
        <p className="lens-comments-empty">No comments.</p>
      ) : null}
      {!compact && visibleThreads.length ? (
        <ol className="lens-comments-threads">{visibleThreads.map(renderThread)}</ol>
      ) : null}
      {canPage && state.olderThreads !== null ? (
        <Button
          variant="ghost"
          size="xs"
          className="lens-comments-more"
          disabled={state.loadingOlderThreads}
          onClick={() => void threads.loadOlderThreads()}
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
