import "./comment-threads.css";
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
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
  useFocusRequest,
} from "./CommentThreadParts";
import { CommentThreadsBoundary } from "./commentThreadsBoundary";
import { useCommentThreads, type CommentThreadState } from "./useCommentThreads";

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
  const infoRef = useRef<HTMLButtonElement>(null);
  useStoreRefusalFocus(storeRefused !== null, panelRef, infoRef);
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
    const result = await threads.appendTo(thread.id, body);
    setDrafts((current) => settleCommentDraft(current, key, body, result.ok ? "saved" : "failed"));
    if (result.ok) acknowledge(key, result.entry);
  };

  const sendNew = async () => {
    const body = readCommentDraft(drafts, newKey);
    if (!body.trim()) return;
    const result = await threads.startThread(body);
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
        <h3 className="lens-comments-title">Comments</h3>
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
 * On the switch to read-only (the store refused), move focus to the banner's
 * info button only if this panel held the focus on a control the switch
 * removed (focus fell to the body). The switching render still sees the old
 * DOM, so it records whether the panel held the focus before the commit takes
 * the controls away. Never on a repeated refusal, never from another pane,
 * never when nothing in the panel was focused (a background refresh).
 */
function useStoreRefusalFocus(
  latched: boolean,
  panel: RefObject<HTMLElement>,
  info: RefObject<HTMLButtonElement>,
) {
  const wasLatched = useRef(latched);
  const heldFocus = useRef(false);
  if (latched && !wasLatched.current) heldFocus.current = focusIsWithin(panel.current);
  useLayoutEffect(() => {
    if (latched && !wasLatched.current && heldFocus.current && focusWasLost()) {
      info.current?.focus();
    }
    heldFocus.current = false;
    wasLatched.current = latched;
  }, [latched, panel, info]);
}

function focusIsWithin(node: HTMLElement | null): boolean {
  if (!node || typeof document === "undefined") return false;
  const active = document.activeElement;
  return Boolean(active && active !== document.body && node.contains(active));
}

/** The focused control is gone: focus is on the body, nowhere, or on a removed node. */
function focusWasLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected;
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
