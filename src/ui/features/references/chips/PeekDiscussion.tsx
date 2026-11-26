import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Check, MessageSquare } from "lucide-react";
import type { CommentEntryView, CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { CommentAuthorAvatar } from "@/ui/features/comments/CommentThreadParts";
import { replyDoorAuthorText } from "@/ui/features/comments/commentFormat";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { usePeekDiscussion } from "./ReferencePeek";
import "./peekDiscussion.css";

type PeekSubject = Extract<CommentSubjectInput, { kind: "task" | "decision" }>;
type Props = { subject: PeekSubject; alias: string; renderFooter: (toggle: ReactNode) => ReactNode };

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

function Entry({ entry, posted }: { entry: CommentEntryView; posted: boolean }) {
  const author = entry.author;
  const who = author.kind === "unrecognised" ? "Unknown" : author.kind === "reply_door" ? replyDoorAuthorText(author.label) : author.label;
  return <li className="lens-peek-comment">
    <CommentAuthorAvatar author={author} evidence={entry} />
    <div><small><b>{who}</b> · {formatRelativeTime(entry.createdAt)} {posted && <span role="status"><Check />Posted</span>}</small>
      <p>{entry.body}</p></div>
  </li>;
}

function DiscussionBody({ port, subject, alias, onPost }: {
  port: CommentsPort; subject: PeekSubject; alias: string; onPost: () => void;
}) {
  const comments = useCommentThreads(port, subject, "preview");
  const { state } = comments;
  const [chosen, setChosen] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [posted, setPosted] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const posting = useRef(false);
  const sole = state.threads.length === 1 && state.olderThreads === null ? state.threads[0].thread.id : "";
  const selected = state.threads.find(row => row.thread.id === (chosen || sole));
  const destination = chosen || selected?.thread.id || "";
  const draft = drafts[destination] ?? "";
  const field = useRef<HTMLInputElement>(null);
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

  const closed = Boolean(state.subjectClosed || selected?.thread.state === "closed");
  const chooseThread = state.threads.length > 1 || state.olderThreads !== null;
  const canPost = !closed && !state.unavailable && !state.storeUnavailable && !state.loadError &&
    (!!selected || (!chosen && !state.threads.length && state.olderThreads === null));
  async function post() {
    if (!canPost || !draft.trim() || posting.current) return;
    posting.current = true; setBusy(true); setError("");
    try {
      const result = selected ? await comments.appendTo(destination, draft.trim()) : await comments.startThread(draft.trim());
      // An open can succeed before its first append fails. Its existing thread owns the retry.
      if (result.threadId) setChosen(result.threadId);
      if (!result.ok) {
        if (result.threadId && result.threadId !== destination) {
          setDrafts(old => ({ ...old, [destination]: "", [result.threadId!]: draft }));
        }
        setError([result.error.message, result.error.detail].filter(Boolean).join(" "));
        return;
      }
      setDrafts(old => ({ ...old, [destination]: "" }));
      setPosted(result.entry?.id ?? "");
      onPost();
    } catch { setError("Could not post this reply."); }
    finally { posting.current = false; setBusy(false); }
  }

  const keptDraft = draft && <input className="lens-peek-kept-draft" aria-label={"Unposted reply on " + alias} value={draft} readOnly />;
  if (state.phase === "loading") return <p role="status">Loading discussion…</p>;
  if (state.unavailable || state.storeUnavailable || state.loadError) {
    return <><p role="alert">{state.loadError?.message || "Discussion unavailable"}</p>{keptDraft}</>;
  }
  return <>
    {chooseThread && <select aria-label="Discussion thread" ref={selector} value={selected?.thread.id ?? ""}
      disabled={busy} onChange={e => { setChosen(e.target.value); setError(""); }}>
      <option value="" disabled>Choose a discussion</option>
      {state.threads.map(({ thread }) => <option key={thread.id} value={thread.id}>
        {thread.alias}{thread.title ? " · " + thread.title : ""}{thread.state === "closed" ? " · closed" : ""}
      </option>)}
    </select>}
    {state.olderThreads !== null && <button type="button" className="lens-peek-btn" disabled={state.loadingOlderThreads || busy}
      onClick={() => void comments.loadOlderThreads()}>Show older discussions</button>}
    {selected && selected.entries.length > 0 && <ol>{selected.entries.slice(-2).map(entry =>
      <Entry key={entry.id} entry={entry} posted={posted === entry.id} />)}</ol>}
    {closed && <p>{state.subjectClosed || "Discussion closed"}</p>}
    {chosen && !selected && <p role="status">This discussion is no longer available.</p>}
    {!canPost && keptDraft}
    {canPost && <form onSubmit={e => { e.preventDefault(); void post(); }}>
      <input ref={field} type="text" value={draft} autoComplete="off" readOnly={busy}
        aria-label={"Reply or ask on " + alias} placeholder="Reply or ask"
        onChange={e => {
          const value = e.target.value;
          if (destination) setChosen(destination);
          setDrafts(old => ({ ...old, [destination]: value })); setError("");
        }} />
      <button type="submit" aria-label="Post reply" title="Post reply" disabled={busy || !draft.trim()}><ArrowUp aria-hidden="true" /></button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </>;
}

export function PeekDiscussion({ subject, alias, renderFooter }: Props) {
  const { discussionOpen, setDiscussionOpen } = usePeekDiscussion();
  const port = useRuntimeCommentsPort();
  const { count, refresh } = useCount(port, subject);
  const panelId = useId();
  const id = subject.kind === "task" ? subject.taskId : subject.decisionId;
  const projectId = subject.kind === "decision" ? subject.projectId : null;
  // A profile switch may reuse both the alias and the stable subject id.
  const visit = useRef({ port, generation: 0 });
  if (visit.current.port !== port) visit.current = { port, generation: visit.current.generation + 1 };
  const label = count === null ? "Discussion" : `Discussion, ${count} ${count === 1 ? "comment" : "comments"}`;
  return <>
    {discussionOpen && <section className="lens-peek-discussion" aria-label={alias + " discussion"} id={panelId}>
      {port ? <DiscussionBody key={JSON.stringify([visit.current.generation, subject.kind, id, projectId])}
        port={port} subject={subject} alias={alias} onPost={refresh} /> : <p>Discussion unavailable</p>}
    </section>}
    {renderFooter(<button type="button" className="lens-peek-discuss" data-peek-discuss=""
      aria-label={label} title={label} aria-expanded={discussionOpen} aria-controls={panelId}
      onClick={() => setDiscussionOpen(!discussionOpen)}>
      <MessageSquare aria-hidden="true" />{count != null && count > 0 ? count : null}
    </button>)}
  </>;
}
