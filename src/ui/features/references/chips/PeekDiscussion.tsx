import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Input } from "@/ui/design/primitives";
import { ArrowUp, ArrowUpRight, Check, MessageSquare } from "lucide-react";
import type { CommentEntryView, CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { PeekReplyDraft, useNewPeekReplyOwner, usePeekReplyOwner, type PeekReplyOwner } from "./peekReplyDraft";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { CommentAuthorAvatar, CommentDeliveryNote, type CommentDeliveryControls } from "@/ui/features/comments/CommentThreadParts";
import { MENTION_OWNER_THREAD, MENTION_PENDING, MENTION_SAVE_ONLY, useCommentMentions, withOwnerLead } from "@/ui/features/comments/CommentMentions";
import { mentionTargetsOf, ownerOf, recipientsDecision } from "@/ui/features/comments/recipientDecision";
import { canSend, type CommentSendOutcome } from "@/ui/features/comments/sendComment";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { replyDoorAuthorText } from "@/ui/features/comments/commentFormat";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { InlineDiscussionScope, useDiscardPeekReply, usePeekDiscussion, type PeekActions } from "./ReferencePeek";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { getAgentPeekDraft, setAgentPeekDraft, subscribeAgentPeekDraft } from "./agentPeekDrafts";
import type { DiscussionReference } from "./discussionReference";
import { PeekComposer, revealInPeek } from "./PeekShell";
import { onReferenceDataResetForTests } from "./referenceData";
import "./peekDiscussion.css";

const DISCUSSION_COUNT_CACHE_MAX = 256;
const DISCUSSION_COUNT_CACHE_TTL_MS = 60_000;
let discussionCountCaches = new WeakMap<CommentsPort, Map<string, { count: number | null; at: number }>>();
onReferenceDataResetForTests(() => {
  discussionCountCaches = new WeakMap();
});

function readCachedDiscussionCount(
  port: CommentsPort | null,
  kind: "task" | "decision",
  id: string,
): { found: true; count: number | null } | { found: false } {
  if (!port) return { found: false };
  const bucket = discussionCountCaches.get(port);
  if (!bucket) return { found: false };
  const key = `${kind}:${id}`;
  const hit = bucket.get(key);
  if (!hit) return { found: false };
  if (Date.now() - hit.at > DISCUSSION_COUNT_CACHE_TTL_MS) {
    bucket.delete(key);
    return { found: false };
  }
  bucket.delete(key);
  bucket.set(key, hit);
  return { found: true, count: hit.count };
}

function writeCachedDiscussionCount(
  port: CommentsPort,
  kind: "task" | "decision",
  id: string,
  count: number | null,
): void {
  let bucket = discussionCountCaches.get(port);
  if (!bucket) {
    bucket = new Map();
    discussionCountCaches.set(port, bucket);
  }
  const key = `${kind}:${id}`;
  bucket.delete(key);
  bucket.set(key, { count, at: Date.now() });
  while (bucket.size > DISCUSSION_COUNT_CACHE_MAX) {
    const oldest = bucket.keys().next().value;
    if (oldest === undefined) break;
    bucket.delete(oldest);
  }
}

type PeekSubject = Extract<CommentSubjectInput, { kind: "task" | "decision" }>;
type Props = {
  subject: PeekSubject;
  decisionAsker?: { kind: string; id: string } | null;
  taskOwner?: { projectId: string | null; assigneeId: string | null };
  alias: string;
  renderFooter: (toggle: ReactNode) => ReactNode;
  /** Places the open discussion and the footer; a peek shell puts them in its middle and foot. */
  layout?: (panel: ReactNode, footer: ReactNode) => ReactNode;
};

function useCount(port: CommentsPort | null, subject: PeekSubject) {
  const kind = subject.kind;
  const id = kind === "task" ? subject.taskId : subject.decisionId;
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(v => v + 1), []);
  const owner = useMemo(() => ({ port, kind, id }), [port, kind, id]);
  const cached = readCachedDiscussionCount(port, kind, id);
  const [reading, setReading] = useState<{ owner: typeof owner; count: number | null } | undefined>(
    () => (cached.found ? { owner, count: cached.count } : undefined),
  );
  useEffect(() => {
    if (!port) return;
    let live = true, generation = 0;
    async function read() {
      const run = ++generation;
      let count = null;
      let ok = false;
      try {
        if (kind === "task" && port?.listTaskSummaries) {
          const rows = await port.listTaskSummaries([id]);
          count = rows.find(r => r.taskId === id)?.count ?? 0;
          ok = true;
        } else if (kind === "decision" && port?.listDecisionSummaries) {
          const rows = await port.listDecisionSummaries([id]);
          count = rows.find(r => r.decisionId === id)?.count ?? 0;
          ok = true;
        }
      } catch { /* A failed read has no count. */ }
      if (ok && port) writeCachedDiscussionCount(port, kind, id, count);
      if (live && generation === run) setReading({ owner, count });
    }
    void read();
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = port.subscribe(change => {
        if ((!change.subjectKind || change.subjectKind === kind) && (!change.subjectKey || change.subjectKey === id)) void read();
      });
    } catch { /* The summary snapshot still stands. */ }
    return () => {
      live = false;
      try { unsubscribe?.(); } catch { /* A disconnected port may already be closed. */ }
    };
  }, [owner, port, kind, id, version]);
  const count = reading?.owner === owner ? reading.count : (cached.found ? cached.count : null);
  return { count, refresh };
}

/** The name a peek shows for a comment's author (the same reading every peek row uses). */
export function peekCommentAuthorName(author: CommentEntryView["author"]): string {
  return author.kind === "unrecognised" ? "Unknown" : author.kind === "reply_door" ? replyDoorAuthorText(author.label) : author.label;
}

/** One stored comment as a peek row: avatar, resolved author, age, text. */
export function PeekCommentRow({ entry, text }: { entry: CommentEntryView; text?: string }) {
  return <li className="lens-peek-comment">
    <CommentAuthorAvatar author={entry.author} evidence={entry} />
    <div><small><b>{peekCommentAuthorName(entry.author)}</b> {formatRelativeTime(entry.createdAt)}</small>
      <p>{text ?? entry.body}</p></div>
  </li>;
}

function Entry({ entry, posted, controls }: { entry: CommentEntryView; posted: boolean; controls: CommentDeliveryControls }) {
  const author = entry.author;
  const who = peekCommentAuthorName(author);
  return <li className="lens-peek-comment">
    <CommentAuthorAvatar author={author} evidence={entry} />
    <div><small><b>{who}</b> · {formatRelativeTime(entry.createdAt)} {posted && <span role="status"><Check />Posted</span>}</small>
      <p>{entry.body}</p>
      {(controls.sendingTo || controls.outcomes?.length || entry.delivery.length > 0) ?
        <CommentDeliveryNote entry={entry} controls={controls} /> : null}</div>
  </li>;
}

function DiscussionBody({ editor, port, subject, taskOwner, decisionAsker, alias, onPost }: {
  editor: PeekReplyDraft;
  taskOwner: Props["taskOwner"];
  decisionAsker?: Props["decisionAsker"];
  port: CommentsPort; subject: PeekSubject; alias: string; onPost: () => void;
}) {
  const comments = useCommentThreads(port, subject, "preview");
  const { state } = comments;
  const { chosen, drafts, busy } = useSyncExternalStore(editor.subscribe, editor.snapshot);
  const [posted, setPosted] = useState("");
  const [error, setError] = useState("");
  const sole = state.threads.length === 1 && state.olderThreads === null ? state.threads[0].thread.id : "";
  const selected = state.threads.find(row => row.thread.id === (chosen || sole));
  // Before any thread exists, the author owns an unaddressed draft. A peer
  // opening a thread does not grant that new thread the draft.
  const needsDestination = !busy && !chosen && !!drafts[""] && state.threads.length > 0;
  const destination = needsDestination || (busy && !chosen) ? "" : chosen || selected?.thread.id || "";
  const draft = drafts[destination] ?? "";
  useDiscardPeekReply(() => {
    const current = editor.snapshot();
    if (state.phase !== "ready" || current.busy || !current.drafts[destination]) return;
    editor.update({ drafts: { ...current.drafts, [destination]: "" } });
  });
  const field = useRef<HTMLInputElement>(null);
  const host = useProjectCommentDelivery(subject.kind === "decision"
    ? { projectId: subject.projectId ?? null, decisionAsker }
    : taskOwner ?? { projectId: null, assigneeId: null });
  const delivery = canSend(port) ? host : null;
  const latest = useRef(delivery);
  latest.current = delivery;
  const owner = ownerOf(delivery);
  const candidates = delivery ? mentionTargetsOf(delivery).map(({ candidate }) => candidate) : [];
  const { targets } = recipientsDecision(delivery, draft);
  const postLabel = targets?.length ? "Send to " + targets.map(t => t.label).join(", ") : delivery ? "Save comment" : "Post reply";
  function edit(value: string) {
    editor.update({ chosen: destination, drafts: { ...drafts, [destination]: value } });
    setError("");
  }
  const mentions = useCommentMentions({
    fieldRef: field, value: draft, disabled: busy, onChange: edit,
    control: candidates.length ? {
      candidates,
      owner: candidates.find(candidate => candidate.key === owner?.linkId) ?? null,
      ownerTitle: MENTION_OWNER_THREAD,
      reachOf: key => {
        const label = candidates.find(candidate => candidate.key === key)?.label.toLowerCase();
        return targets?.some(target => target.linkId === key || target.label.toLowerCase() === label)
          ? { notified: true, reason: null }
          : { notified: false, reason: targets ? MENTION_SAVE_ONLY : MENTION_PENDING };
      },
    } : null,
  });
  const selector = useRef<HTMLSelectElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (state.phase !== "ready" || focused.current) return;
    const control = field.current ?? selector.current;
    if (control) { control.focus({ preventScroll: true }); focused.current = true; }
  }, [state.phase, destination]);
  useEffect(() => {
    if (!posted) return;
    const timer = window.setTimeout(() => setPosted(""), 4000);
    return () => window.clearTimeout(timer);
  }, [posted]);

  const closed = Boolean(state.subjectClosed || (selected?.thread.state === "closed" && !(subject.kind === "decision" && selected.thread.closedReason === "decision decided")));
  const chooseThread = needsDestination || state.threads.length > 1 || state.olderThreads !== null;
  const canPost = !needsDestination && !closed && !state.unavailable && !state.storeUnavailable && !state.loadError &&
    (!!selected || (!chosen && !state.threads.length && state.olderThreads === null));
  async function post() {
    if (!canPost || !draft.trim() || editor.snapshot().busy || !targets) return;
    editor.update({ busy: true }); setError("");
    try {
      const typed = draft.trim();
      const body = targets.length ? withOwnerLead(typed, owner) : typed;
      const send = delivery ? { delivery: () => latest.current, typed } : undefined;
      const result = selected ? await comments.appendTo(destination, body, send) : await comments.startThread(body, send);
      // An open can succeed before its first append fails. Its existing thread owns the retry.
      if (result.threadId) editor.update({ chosen: result.threadId });
      if (!result.ok) {
        if (result.threadId && result.threadId !== destination) {
          editor.update({ drafts: { ...editor.snapshot().drafts, [destination]: "", [result.threadId]: draft } });
        }
        setError([result.error.message, result.error.detail].filter(Boolean).join(" "));
        return;
      }
      editor.update({ drafts: { ...editor.snapshot().drafts, [destination]: "" } });
      setPosted(result.entry?.id ?? "");
      onPost();
    } catch { setError("Could not post this reply."); }
    finally { editor.update({ busy: false }); }
  }

  const keptDraft = draft && <Input className="lens-peek-kept-draft" aria-label={"Unposted reply on " + alias} value={draft} readOnly />;
  if (state.phase === "loading") return <p role="status">Loading discussion…</p>;
  if (state.unavailable || state.storeUnavailable || state.loadError) {
    return <><p role="alert">{state.loadError?.message || "Discussion unavailable"}</p>{keptDraft}</>;
  }
  return <>
    {chooseThread && <select aria-label="Discussion thread" ref={selector} value={destination}
      disabled={busy} onChange={e => {
        const chosen = e.target.value;
        const assigned = needsDestination ? { ...drafts, "": "", [chosen]: draft } : drafts;
        editor.update({ chosen, drafts: assigned });
        setError("");
      }}>
      <option value="" disabled>Choose a discussion</option>
      {state.threads.map(({ thread }) => <option key={thread.id} value={thread.id}>
        {thread.alias}{thread.title ? " · " + thread.title : ""}{thread.state === "closed" ? " · closed" : ""}
      </option>)}
    </select>}
    {state.olderThreads !== null && <button type="button" className="lens-peek-btn" disabled={state.loadingOlderThreads || busy}
      onClick={() => void comments.loadOlderThreads()}>Show older discussions</button>}
    {selected && selected.entries.length > 0 && <ol>{selected.entries.slice(-2).map(entry =>
      <Entry key={entry.id} entry={entry} posted={posted === entry.id} controls={{
        sendingTo: selected.sending[entry.id] ?? null,
        outcomes: selected.sendOutcomes[entry.id] ?? null,
        nameForRecipient: recipient => delivery?.storedRecipientLabel?.(recipient) ?? "Agent",
      }} />)}</ol>}
    {closed && <p>{state.subjectClosed || "Discussion closed"}</p>}
    {chosen && !selected && <p role="status">This discussion is no longer available.</p>}
    <PeekComposer className="lens-peek-discussion lens-peek-discussion-composer">
    {!canPost && keptDraft}
    {canPost && <form onSubmit={e => { e.preventDefault(); void post(); }}>
      {mentions.list(<Input ref={field} type="text" value={draft} autoComplete="off" readOnly={busy}
        aria-label={"Reply or ask on " + alias} placeholder="Reply or ask"
        {...mentions.fieldProps}
        onKeyDown={mentions.handleKeyDown}
        onChange={e => { edit(e.target.value); mentions.handleChange(e); }} />)}
      {mentions.button}
      <button type="submit" aria-label={postLabel} title={postLabel} disabled={busy || !draft.trim() || !targets}><ArrowUp aria-hidden="true" /></button>
    </form>}
    {canPost && mentions.status}
    {error && <p role="alert">{error}</p>}
    </PeekComposer>
  </>;
}

export function PeekDiscussion(props: Props) {
  const owner = usePeekReplyOwner();
  return owner ? <SubjectDiscussion {...props} owner={owner} />
    : <StandaloneDiscussion {...props} />;
}

/** The approved compact discussion, hosted in place outside a reference peek. */
export function InlineSubjectDiscussion({ subject, alias, taskOwner, decisionAsker }: Omit<Props, "renderFooter">) {
  const inherited = usePeekReplyOwner();
  const local = useNewPeekReplyOwner();
  const owner = inherited ?? local;
  const visit = useRef({ owner, generation: 0 });
  if (visit.current.owner !== owner) visit.current = { owner, generation: visit.current.generation + 1 };
  const id = subject.kind === "task" ? subject.taskId : subject.decisionId;
  const key = JSON.stringify([visit.current.generation, subject.kind, id, subject.kind === "decision" ? subject.projectId : null]);
  return <InlineDiscussionScope key={key}>
    <SubjectDiscussion subject={subject} alias={alias} taskOwner={taskOwner} decisionAsker={decisionAsker} owner={owner} renderFooter={toggle => <footer>{toggle}</footer>} />
  </InlineDiscussionScope>;
}

function StandaloneDiscussion(props: Props) {
  const owner = useNewPeekReplyOwner();
  return <SubjectDiscussion {...props} owner={owner} />;
}

function SubjectDiscussion({ subject, alias, taskOwner, decisionAsker, renderFooter, layout, owner }: Props & { owner: PeekReplyOwner }) {
  const { discussionOpen, setDiscussionOpen } = usePeekDiscussion();
  const section = useRef<HTMLElement>(null);
  useEffect(() => {
    if (discussionOpen) revealInPeek(section.current);
  }, [discussionOpen]);
  const { port } = owner;
  const { count, refresh } = useCount(port, subject);
  const panelId = useId();
  const id = subject.kind === "task" ? subject.taskId : subject.decisionId;
  const projectId = subject.kind === "decision" ? subject.projectId : null;
  const visit = useRef({ owner, generation: 0 });
  if (visit.current.owner !== owner) visit.current = { owner, generation: visit.current.generation + 1 };
  const key = JSON.stringify([subject.kind, id, projectId]);
  const editor = useMemo(() => {
    let draft = owner.editors.get(key);
    if (!draft) { draft = new PeekReplyDraft(); owner.editors.set(key, draft); }
    return draft;
  }, [owner, key]);
  const label = count === null ? "Discussion" : `Discussion, ${count} ${count === 1 ? "comment" : "comments"}`;
  const panel = discussionOpen && <section ref={section} className="lens-peek-discussion" aria-label={alias + " discussion"} id={panelId}>
    {port ? <DiscussionBody key={visit.current.generation + key} editor={editor}
      port={port} subject={subject} taskOwner={taskOwner} decisionAsker={decisionAsker} alias={alias} onPost={refresh} /> : <p>Discussion unavailable</p>}
  </section>;
  const footer = renderFooter(<button type="button" className="lens-peek-discuss" data-peek-discuss=""
    aria-label={label} title={label} aria-expanded={discussionOpen} aria-controls={panelId}
    onClick={() => setDiscussionOpen(!discussionOpen)}>
    <MessageSquare aria-hidden="true" />{count != null && count > 0 ? count : null}
  </button>);
  return layout ? layout(panel, footer) : <>{panel}{footer}</>;
}

/** The draft key of one referenced thread: drafts outlive the peek until posted (the agent peek's pattern). */
export function discussionReplyDraftKey(discussion: Pick<DiscussionReference, "threadId">): string {
  return "discussion:" + discussion.threadId;
}

/**
 * A discussion reference's foot (approved revision 2 Thread peek): an inline Reply
 * that appends to exactly the referenced thread through the shared comment
 * path (saved, then sent to the owner and any @mentions), and a separate
 * open-thread action. A closed thread takes no reply; a draft survives a
 * failed post, a closed peek and a closed thread.
 */
export function DiscussionThreadFoot({ discussion, closed, actions, onClose }: {
  discussion: DiscussionReference;
  /** `null`: the thread's state is not known (yet), so no reply is offered. */
  closed: boolean | null;
  actions: PeekActions;
  onClose?: () => void;
}) {
  const phone = usePhoneLayout();
  const port = useRuntimeCommentsPort();
  const subject = useMemo<PeekSubject>(() => discussion.ownerKind === "task"
    ? { kind: "task", taskId: discussion.ownerId, alias: discussion.ownerRef, title: discussion.ownerTitle }
    : { kind: "decision", decisionId: discussion.ownerId, alias: discussion.ownerRef, projectId: discussion.projectId, title: discussion.ownerTitle },
  [discussion]);
  const comments = useCommentThreads(port, subject, "preview");
  const { subjectClosed, unavailable, storeUnavailable } = comments.state;
  const key = discussionReplyDraftKey(discussion);
  const subscribe = useCallback((listener: () => void) => subscribeAgentPeekDraft(key, listener), [key]);
  const read = useCallback(() => getAgentPeekDraft(key), [key]);
  const draft = useSyncExternalStore(subscribe, read, read);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const host = useProjectCommentDelivery(discussion.ownerKind === "decision"
    ? { projectId: discussion.projectId, decisionAsker: discussion.decisionAsker ?? null }
    : { projectId: discussion.projectId, assigneeId: discussion.assigneeId ?? null });
  const delivery = canSend(port) ? host : null;
  const latest = useRef(delivery);
  latest.current = delivery;
  const owner = ownerOf(delivery);
  const { targets } = recipientsDecision(delivery, draft);
  const postLabel = targets?.length ? "Send to " + targets.map(t => t.label).join(", ") : delivery ? "Save comment" : "Post reply";
  const shut = closed === true || Boolean(subjectClosed);
  const canPost = closed === false && !subjectClosed && !unavailable && !storeUnavailable && Boolean(port);

  async function post() {
    const typed = draft.trim();
    if (!canPost || busy || !typed || !targets) return;
    setBusy(true); setError("");
    try {
      const body = targets.length ? withOwnerLead(typed, owner) : typed;
      const send = delivery ? {
        delivery: () => latest.current, typed,
        onSent: (sent: Promise<CommentSendOutcome[]>) => {
          void sent.then(outcomes => {
            const failed = outcomes.filter(outcome => !outcome.ok);
            if (failed.length) setError(failed.map(outcome => `Not sent to ${outcome.label}: ${outcome.error ?? "unknown error"}`).join(" "));
          }, () => setError("Saved, but Lens could not send it."));
        },
      } : undefined;
      const result = await comments.appendTo(discussion.threadId, body, send);
      if (!result.ok) {
        // The store's message; its detail carries internal ids, not words for the person.
        setError(result.error.message || "Could not post this reply.");
        return;
      }
      // Only the posted text clears: anything typed while it was saving stays.
      if (getAgentPeekDraft(key) === draft) setAgentPeekDraft(key, "");
    } catch {
      setError("Could not post this reply.");
    } finally {
      setBusy(false);
    }
  }

  const open = actions.open && <button type="button" className="lens-peek-action lens-discussion-open" data-peek-initial=""
    aria-label="Open discussion" title="Open discussion" onClick={() => {
      if (phone) onClose?.();
      actions.open?.();
    }}><ArrowUpRight aria-hidden="true" /></button>;

  return <div className="lens-peek-foot lens-discussion-foot">
    {canPost && <form className="lens-discussion-reply" onSubmit={event => { event.preventDefault(); void post(); }}>
      <input type="text" value={draft} readOnly={busy} autoComplete="off"
        aria-label={"Reply to " + (discussion.threadTitle || discussion.ownerTitle)} placeholder="Reply…"
        onChange={event => { setError(""); setAgentPeekDraft(key, event.target.value); }} />
      <button type="submit" aria-label={postLabel} title={postLabel} disabled={busy || !draft.trim() || !targets}>
        <ArrowUp aria-hidden="true" />
      </button>
    </form>}
    {!canPost && shut && <span className="lens-discussion-closed" role="status">Discussion closed</span>}
    {!canPost && <span className="lens-peek-foot-space" aria-hidden="true" />}
    {open}
    {!canPost && shut && draft && <Input className="lens-peek-kept-draft lens-discussion-kept" aria-label="Unposted reply" value={draft} readOnly />}
    {error && <p className="lens-discussion-error" role="alert">{error}</p>}
  </div>;
}
