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
import { Button } from "@/ui/design/primitives";
import type {
  CommentEntryView,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import {
  NO_DRAFTS,
  commentDraftKey,
  editCommentDraft,
  readCommentDraft,
  settleCommentDraft,
  type CommentDrafts,
} from "./commentDrafts";
import { NOT_SENT_MARKER, unavailableText } from "./commentFormat";
import {
  CommentComposer,
  CommentKeptDraft,
  CommentNoticeLine,
  CommentStoreAnnouncer,
  CommentStoreReadOnly,
  CommentSubjectChip,
  CommentThreadCard,
  CommentUnavailableLine,
  focusWithRing,
  useFocusRequest,
  type ExplainButtonHandle,
} from "./CommentThreadParts";
import { CommentThreadsBoundary } from "./commentThreadsBoundary";
import {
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
};

/**
 * Comment threads about one subject (C40). Everything goes through the
 * comments port; nothing here is sent anywhere.
 */
export function CommentThreads(props: CommentThreadsProps) {
  return (
    <CommentThreadsBoundary label={props.label}>
      <CommentThreadsPanel {...props} />
    </CommentThreadsBoundary>
  );
}

function CommentThreadsPanel({
  subject,
  port: givenPort,
  readOnly = false,
  unavailableReason = null,
  label = "Comments",
}: CommentThreadsProps) {
  const runtimePort = useRuntimeCommentsPort();
  const port = givenPort === undefined ? runtimePort : givenPort;
  const threads = useCommentThreads(port, subject);
  const { identity, state } = threads;
  const [drafts, setDrafts] = useState<CommentDrafts>(NO_DRAFTS);
  const [acks, setAcks] = useState<Readonly<Record<string, string>>>({});
  const [composingNew, setComposingNew] = useState<string | null>(null);

  const unavailable = Boolean(unavailableReason) || state.unavailable;
  // A refused comment store (latched in the hook, which also refuses these
  // actions itself): no write and no older page until it recovers.
  const storeRefused = state.storeUnavailable;
  // While read-only, a focus request is retired rather than kept for later.
  const focus = useFocusRequest(storeRefused === null);
  const panelRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const infoRef = useRef<ExplainButtonHandle>(null);
  const sendIntent = useSendIntent(panelRef, identity);
  useReadOnlyFocus({ latched: storeRefused !== null, identity, panelRef, titleRef, infoRef, sendIntent });
  const canPage = storeRefused === null;
  const canWrite = !readOnly && !unavailable && canPage && port !== null;
  const newKey = commentDraftKey(identity, null);
  const showNewComposer =
    canWrite &&
    (composingNew === identity || (state.phase === "ready" && !state.loadError && state.threads.length === 0));

  const edit = useCallback((key: string, text: string) => {
    setDrafts((current) => editCommentDraft(current, key, text));
    setAcks((current) => (key in current ? withoutKey(current, key) : current));
  }, []);

  const acknowledge = (key: string, entry: CommentEntryView | null) => {
    const text = entry ? `Saved as ${entry.alias}. Not sent to an agent yet.` : NOT_SENT_MARKER;
    setAcks((current) => ({ ...current, [key]: text }));
  };

  const sendTo = async (thread: CommentThreadView) => {
    const key = commentDraftKey(identity, thread.id);
    const body = readCommentDraft(drafts, key);
    if (!body.trim()) return;
    const intent = sendIntent.capture();
    const result = await threads.appendTo(thread.id, body);
    sendIntent.settle(intent, result);
    setDrafts((current) => settleCommentDraft(current, key, body, result.ok ? "saved" : "failed"));
    if (result.ok) acknowledge(key, result.entry);
  };

  const sendNew = async () => {
    const body = readCommentDraft(drafts, newKey);
    if (!body.trim()) return;
    const intent = sendIntent.capture();
    const result = await threads.startThread(body);
    sendIntent.settle(intent, result);
    if (result.ok) {
      const threadKey = commentDraftKey(identity, result.threadId);
      setDrafts((current) => settleCommentDraft(current, newKey, body, "saved"));
      acknowledge(threadKey, result.entry);
      setComposingNew((current) => (current === identity ? null : current));
      focus.request(threadKey);
      return;
    }
    if (result.threadId) {
      // The thread exists but its first comment was not saved: the text
      // moves to that thread, where it can be sent again.
      const threadKey = commentDraftKey(identity, result.threadId);
      setDrafts((current) => settleCommentDraft(current, newKey, body, "failed", threadKey));
      setComposingNew((current) => (current === identity ? null : current));
      focus.request(threadKey);
    }
  };

  const renderThread = (entry: CommentThreadState) => {
    const { thread } = entry;
    const key = commentDraftKey(identity, thread.id);
    const open = thread.state === "open";
    const actions = canWrite ? (
      open ? (
        <Button
          variant="ghost"
          size="xs"
          disabled={entry.busy !== null}
          aria-label={`Close thread ${thread.alias}`}
          onClick={() => void threads.closeThread(thread.id)}
        >
          Close thread
        </Button>
      ) : (
        <Button
          variant="ghost"
          size="xs"
          disabled={entry.busy !== null}
          aria-label={`Reopen thread ${thread.alias}`}
          onClick={() => {
            void threads.reopenThread(thread.id).then((ok) => {
              if (ok) focus.request(key);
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
      canWrite && open ? (
        <CommentComposer
          ref={focus.register(key)}
          label={`Comment on ${thread.alias}`}
          sendLabel={`Send comment on ${thread.alias}`}
          value={readCommentDraft(drafts, key)}
          busy={entry.busy !== null}
          acknowledgement={acks[key] ?? null}
          onChange={(text) => edit(key, text)}
          onSend={() => void sendTo(thread)}
        />
      ) : storeRefused ? (
        <CommentKeptDraft text={readCommentDraft(drafts, key)} />
      ) : null;
    return (
      <li key={thread.id} className="lens-comments-thread-item">
        <CommentThreadCard
          thread={thread}
          entries={entry.entries}
          recipients={entry.recipients}
          recipientsError={entry.recipientsError}
          error={entry.error}
          actions={actions}
          composer={composer}
          earlier={earlier}
        />
      </li>
    );
  };

  return (
    <section ref={panelRef} className="lens-comments" aria-label={label}>
      <header className="lens-comments-head">
        {/* Focusable by script only: where focus goes when recovery removes the info button. */}
        <h3 ref={titleRef} className="lens-comments-title" tabIndex={-1}>
          Comments
        </h3>
        {state.threads.length ? (
          <span className="lens-comments-count">
            {state.threads.length === 1 ? "1 thread" : `${state.threads.length} threads`}
          </span>
        ) : null}
        {canWrite && state.threads.length > 0 && composingNew !== identity ? (
          <Button
            variant="ghost"
            size="xs"
            className="lens-comments-new"
            onClick={() => {
              setComposingNew(identity);
              focus.request(newKey);
            }}
          >
            New thread
          </Button>
        ) : null}
      </header>
      <CommentSubjectChip subject={subject} />
      <CommentStoreAnnouncer reason={storeRefused ? storeRefused.reason : null} />
      {storeRefused ? <CommentStoreReadOnly ref={infoRef} reason={storeRefused.reason} /> : null}
      {unavailable ? (
        <CommentUnavailableLine
          reason={unavailableReason || port ? "subject" : "port"}
          text={unavailableReason || (port ? unavailableText(subject) : "Comments are not available in this window.")}
        />
      ) : null}
      {state.loadError && port ? <CommentNoticeLine notice={state.loadError} /> : null}
      {showNewComposer ? (
        <div className="lens-comments-new-thread">
          <CommentComposer
            ref={focus.register(newKey)}
            label={state.threads.length ? "First comment of a new thread" : "Start a thread"}
            sendLabel="Send first comment of a new thread"
            value={readCommentDraft(drafts, newKey)}
            busy={state.openingThread}
            acknowledgement={null}
            onChange={(text) => edit(newKey, text)}
            onSend={() => void sendNew()}
            onCancel={
              state.threads.length
                ? () => setComposingNew((current) => (current === identity ? null : current))
                : undefined
            }
          />
        </div>
      ) : storeRefused ? (
        <CommentKeptDraft text={readCommentDraft(drafts, newKey)} />
      ) : null}
      {state.newThreadError ? <CommentNoticeLine notice={state.newThreadError} /> : null}
      {state.phase === "loading" && !state.threads.length ? (
        <p className="lens-comments-empty" role="status">
          Loading comments
        </p>
      ) : null}
      {state.phase === "ready" && !state.threads.length && !state.loadError && !canWrite && !storeRefused ? (
        <p className="lens-comments-empty">No comments.</p>
      ) : null}
      {state.threads.length ? (
        <ol className="lens-comments-threads">{state.threads.map(renderThread)}</ol>
      ) : null}
      {canPage && state.olderThreads !== null ? (
        <Button
          variant="ghost"
          size="xs"
          className="lens-comments-more"
          disabled={state.loadingOlderThreads}
          onClick={() => void threads.loadOlderThreads()}
        >
          {state.loadingOlderThreads ? "Loading older threads" : "Show older threads"}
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
type SendIntent = { owner: string; control: Element; release: () => void };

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
function useSendIntent(panel: RefObject<HTMLElement>, identity: string): SendIntentControl {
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
    const intent: SendIntent = { owner: identity, control, release: () => undefined };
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
  }, [drop, identity, panel]);
  const settle = useCallback(
    (intent: SendIntent | null, result: CommentWriteResult) => {
      if (result.ok || result.error.code !== "store_unavailable") drop(intent);
    },
    [drop],
  );
  // A task switch or unmount drops it.
  useEffect(() => () => drop(), [drop, identity]);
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
 * - Back (same owner only): to the Comments heading, only if focus was on the
 *   info button or in its open popover and is lost with them. Never to a
 *   composer, never from a surviving control, never across a task switch.
 * Switching renders still see the DOM before their commit, so they record
 * where the focus was.
 */
function useReadOnlyFocus({
  latched,
  identity,
  panelRef,
  titleRef,
  infoRef,
  sendIntent,
}: {
  latched: boolean;
  identity: string;
  panelRef: RefObject<HTMLElement>;
  titleRef: RefObject<HTMLHeadingElement>;
  infoRef: RefObject<ExplainButtonHandle>;
  sendIntent: SendIntentControl;
}) {
  const seen = useRef({ latched, identity });
  const panelHeldFocus = useRef(false);
  const explanationHeldFocus = useRef(false);
  if (latched && !seen.current.latched) panelHeldFocus.current = focusIsWithin(panelRef.current);
  if (!latched && seen.current.latched && seen.current.identity === identity) {
    explanationHeldFocus.current = focusIsOnExplanation(infoRef.current?.button() ?? null);
  }
  useLayoutEffect(() => {
    const before = seen.current;
    if (latched && !before.latched) {
      const intent = sendIntent.current.current;
      const intended = intent !== null && intent.owner === identity;
      if ((panelHeldFocus.current || intended) && focusWasLost(intent?.control ?? null)) {
        infoRef.current?.focusAutomatically();
      }
    } else if (!latched && before.latched && before.identity === identity) {
      const title = titleRef.current;
      if (explanationHeldFocus.current && title && focusWasLost(null)) focusWithRing(title);
    }
    // An intent is honoured once, on this owner's switch; never later.
    if (latched !== before.latched || identity !== before.identity) sendIntent.drop();
    panelHeldFocus.current = false;
    explanationHeldFocus.current = false;
    seen.current = { latched, identity };
  }, [latched, identity, panelRef, titleRef, infoRef, sendIntent]);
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

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
