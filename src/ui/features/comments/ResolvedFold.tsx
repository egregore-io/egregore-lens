// Resolved discussions, wherever comments stand: one line, folded. Opened, each discussion is
// one line too, and a press on it opens the whole of it.
import { Rolls } from "@/ui/design/motion/Rolls";
import "./resolved-fold.css";
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { hasSeenTaskEntry, markTaskDiscussionSeen, subscribeTaskSeen } from "./taskDiscussionSeen";

type Opened = { page: string; shown: boolean; threads: readonly string[] };
const folded = (page: string): Opened => ({ page, shown: false, threads: [] });

/** What is opened among the resolved ones. Kept by whoever stays while the page does; another `page` starts folded. */
export function useResolvedFold(page = "") {
  const [state, setState] = useState(() => folded(page));
  const now = state.page === page ? state : folded(page);
  const change = useCallback((next: (now: Opened) => Partial<Opened>) => setState((before) => {
    const current = before.page === page ? before : folded(page);
    return { ...current, ...next(current) };
  }), [page]);
  const toggle = useCallback(() => change(({ shown }) => ({ shown: !shown })), [change]);
  const toggleThread = useCallback((id: string) => change(({ threads }) =>
    ({ threads: threads.includes(id) ? threads.filter((one) => one !== id) : [...threads, id] })), [change]);
  const show = useCallback((id?: string) => change(({ threads }) =>
    ({ shown: true, threads: !id || threads.includes(id) ? threads : [...threads, id] })), [change]);
  return useMemo(() => ({ shown: now.shown, threads: now.threads, toggle, toggleThread, show }),
    [now.shown, now.threads, toggle, toggleThread, show]);
}
export type ResolvedFoldState = ReturnType<typeof useResolvedFold>;

/** A resolved discussion, as far as it says whether an agent wrote in it since. */
export type ResolvedThread = {
  id: string;
  closedAt?: number | null;
  /** The newest are enough. */
  entries: readonly Pick<CommentEntryView, "id" | "author" | "createdAt">[];
};
const seenKey = (id: string) => "resolved:" + id;

/** An agent's answer that came after it was resolved, and that nobody has opened yet. */
export function hasNewAnswer({ id, closedAt, entries }: ResolvedThread): boolean {
  if (!closedAt) return false;
  const answer = entries.findLast(({ author }) => author.kind === "agent" || author.kind === "reply_door");
  return Boolean(answer && answer.createdAt > closedAt && !hasSeenTaskEntry(seenKey(id), answer.id));
}

/** Call where the whole discussion is in sight. */
export function useAnswersSeen(thread: ResolvedThread | null) {
  const id = thread?.id;
  const ids = thread?.entries.map((entry) => entry.id).join("\n");
  useEffect(() => {
    if (id && ids) markTaskDiscussionSeen(seenKey(id), ids.split("\n"));
  }, [id, ids]);
}

/** Draws anew once an answer of one of these was seen, wherever that was. */
function useSeen(ids: readonly string[]) {
  const [, seen] = useState(0);
  const wanted = ids.join("\n");
  useEffect(() => {
    const stops = wanted ? wanted.split("\n").map((id) => subscribeTaskSeen(seenKey(id), () => seen((count) => count + 1))) : [];
    return () => { for (const stop of stops) stop(); };
  }, [wanted]);
}

/** The one line, and what is under it. */
export function ResolvedFold({ threads, count = threads.length, shown, onToggle, children }: {
  threads: readonly ResolvedThread[];
  count?: number;
  shown: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const panel = useId();
  useSeen(threads.map(({ id }) => id));
  if (!count) return null;
  const fresh = threads.some(hasNewAnswer);
  return (
    <div className="resolved-fold">
      <button type="button" className="resolved-fold-line" aria-expanded={shown} aria-controls={shown ? panel : undefined} onClick={onToggle}>
        <ChevronRight aria-hidden="true" />
        <span>Resolved <Rolls>{count}</Rolls></span>
        {fresh ? <span className="resolved-fold-new">New answer</span> : null}
      </button>
      {shown ? <div id={panel} className="resolved-fold-panel"><div>{children}</div></div> : null}
    </div>
  );
}

const firstWords = (body: string) => body.replace(/\s+/g, " ").trim().slice(0, 160);

/** One resolved discussion: place, first words, who, when. Opened, `children` is all of it. */
export function ResolvedLine({ thread, place, words, who, when, open, onToggle, children }: {
  thread: ResolvedThread;
  place?: string | null;
  words: string;
  who: string;
  when: number | null;
  open: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  const panel = useId();
  useSeen([thread.id]);
  const fresh = hasNewAnswer(thread);
  useAnswersSeen(open ? thread : null);
  const said = firstWords(words) || "Comment";
  return (
    <div className="resolved-thread" data-open={open || undefined}>
      <button type="button" className="resolved-thread-line" aria-expanded={open} aria-controls={open ? panel : undefined}
        title={[place, said].filter(Boolean).join(" · ")} onClick={onToggle}>
        <ChevronRight aria-hidden="true" />
        {place ? <small className="resolved-thread-place">{place}</small> : null}
        <span className="resolved-thread-words">{said}</span>
        {fresh ? <span className="resolved-fold-new" role="img" aria-label="New answer" title="New answer" /> : null}
        <small>{who}</small>
        {when ? <time dateTime={new Date(when).toISOString()}>{formatRelativeTime(when)}</time> : null}
      </button>
      {open ? <div id={panel} className="resolved-fold-panel"><div>{children}</div></div> : null}
    </div>
  );
}
