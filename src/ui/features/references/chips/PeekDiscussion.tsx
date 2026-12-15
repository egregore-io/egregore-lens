import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Input } from "@/ui/design/primitives";
import { ArrowUp, Check, MessageSquare } from "lucide-react";
import type { CommentEntryView, CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { PeekReplyDraft, useNewPeekReplyOwner, usePeekReplyOwner, type PeekReplyOwner } from "./peekReplyDraft";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { CommentAuthorAvatar, CommentDeliveryNote, type CommentDeliveryControls } from "@/ui/features/comments/CommentThreadParts";
import { MENTION_OWNER_THREAD, MENTION_PENDING, MENTION_SAVE_ONLY, useCommentMentions, withOwnerLead } from "@/ui/features/comments/CommentMentions";
import { mentionTargetsOf, ownerOf, recipientsDecision } from "@/ui/features/comments/recipientDecision";
import { canSend } from "@/ui/features/comments/sendComment";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { replyDoorAuthorText } from "@/ui/features/comments/commentFormat";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { InlineDiscussionScope, useDiscardPeekReply, usePeekDiscussion } from "./ReferencePeek";
import { PeekComposer, revealInPeek } from "./PeekShell";
import "./peekDiscussion.css";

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
  const [reading, setReading] = useState<{ owner: typeof owner; count: number | null }>();
  useEffect(() => {
    if (!port) return;
    let live = true, generation = 0;
    async function read() {
      const run = ++generation;
      let count = null;
      try {
        if (kind === "task" && port?.listTaskSummaries) {
          const rows = await port.listTaskSummaries([id]);
          count = rows.find(r => r.taskId === id)?.count ?? 0;
        } else if (kind === "decision" && port?.listDecisionSummaries) {
          const rows = await port.listDecisionSummaries([id]);
          count = rows.find(r => r.decisionId === id)?.count ?? 0;
        }
      } catch { /* A failed read has no count. */ }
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
  return { count: reading?.owner === owner ? reading.count : null, refresh };
}

function Entry({ entry, posted, controls }: { entry: CommentEntryView; posted: boolean; controls: CommentDeliveryControls }) {
  const author = entry.author;
  const who = author.kind === "unrecognised" ? "Unknown" : author.kind === "reply_door" ? replyDoorAuthorText(author.label) : author.label;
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
