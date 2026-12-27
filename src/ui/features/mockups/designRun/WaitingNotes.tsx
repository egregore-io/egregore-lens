import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ReviewFile } from "@/runtime/types/reviews";
import { humanErrorMessage } from "@/lib/humanErrors";
import { ReviewSendIsland, useReviewSendIsland } from "@/ui/features/explorer/review/ReviewSendIsland";
import { sendReviewItems } from "@/ui/features/explorer/review/sendReviewNote";
import { reviewSendRoutes } from "@/ui/features/explorer/review/reviewMentions";
import { reviewSnapshotItems } from "@/ui/features/explorer/review/sendReviewSnapshot";
import { canSend } from "@/ui/features/comments/sendComment";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { sendBlocked } from "../sendBlocked";
import { useMockupOwner } from "../useMockupOwner";
import type { RunNote } from "./designRunNotes";

/**
 * Send, in the Notes panel. The live board's own island sends only that board's notes, so a note
 * on another version had no Send once a newer one was shown. Each page with waiting comments gets
 * its line here, except the one whose island is on screen.
 */
export function WaitingNotes({ notes, islandPath, labelOf, sourceAgent, onSent }: {
  notes: readonly RunNote[];
  islandPath: string | null;
  labelOf(note: RunNote): string;
  sourceAgent: string | null;
  onSent(): Promise<unknown> | void;
}) {
  // A page stays until its answer was read: "Sent to @a" must not vanish with the last note.
  const [answered, setAnswered] = useState<ReadonlyMap<string, string>>(new Map());
  const pages = new Map(answered);
  for (const note of notes) if (note.unsent?.length && !note.resolved) pages.set(note.path, labelOf(note));
  if (islandPath) pages.delete(islandPath);
  if (!pages.size) return null;
  return <div className="dr-waiting">
    {[...pages].map(([path, label]) => <PageSend key={path} path={path} label={label} sourceAgent={sourceAgent}
      stamp={notes.filter(note => note.path === path).map(note => `${note.threadId}:${note.replies.length}:${note.unsent?.join("+")}:${note.resolved}`).join()}
      onSent={onSent}
      onAnswer={(shown) => setAnswered(old => {
        if (old.has(path) === shown) return old;
        const next = new Map(old);
        if (shown) next.set(path, label);
        else next.delete(path);
        return next;
      })} />)}
  </div>;
}

function PageSend({ path, label, stamp, sourceAgent, onSent, onAnswer }: {
  path: string;
  label: string;
  /** Changes when this page's notes do. */
  stamp: string;
  sourceAgent: string | null;
  onSent(): Promise<unknown> | void;
  onAnswer(shown: boolean): void;
}) {
  const api = useLensRuntimeOptional()?.comments?.review;
  const port = useRuntimeCommentsPort();
  const [file, setFile] = useState<ReviewFile | null>(null);
  const [error, setError] = useState("");
  const visit = useRef(0);
  const read = useCallback(async () => {
    if (!api) return;
    const mine = ++visit.current;
    try {
      const next = await api.open(path);
      if (mine === visit.current) setFile(next);
    } catch (reason) {
      if (mine === visit.current) setError(humanErrorMessage(reason, "Could not read these notes."));
    }
  }, [api, path]);
  useEffect(() => {
    void read();
    return () => { visit.current++; };
  }, [read, stamp]);

  const items = useMemo(() => (file ? reviewSnapshotItems(file.marks) : []), [file]);
  const owner = useMockupOwner({ path, file, sourceAgent, hasDrafts: items.length > 0 });
  const { project, standalone, delivery } = owner;
  // As on the board itself: a page in no project sends only its own notes.
  const waiting = items.filter(({ mark }) => mark.thread.project_id === (standalone ? null : project));
  const routing = reviewSendRoutes(waiting, ({ mark }) => mark.thread.id, ({ entry }) => entry.body, delivery);
  const island = useReviewSendIsland();
  const shown = island.phase.kind !== "ready";
  const answer = useRef(onAnswer);
  answer.current = onAnswer;
  useEffect(() => { answer.current(shown); }, [shown]);

  // Closed at the click itself: a second one before the next draw must not send again.
  const running = useRef(false);
  const send = async () => {
    if (!api || !canSend(port) || running.current || !waiting.length) return;
    running.current = true;
    setError("");
    const ticket = island.begin(waiting.length, routing.routes);
    try {
      island.done(ticket, waiting.length, await sendReviewItems({ api, port, path, items: waiting, delivery }));
    } catch (reason) {
      island.fail(ticket);
      setError(humanErrorMessage(reason, "Could not send these notes."));
    }
    try {
      await Promise.all([read(), onSent()]);
    } finally {
      running.current = false;
    }
  };

  if (!waiting.length && !shown && !error) return null;
  return <div className="dr-waiting-page">
    <small>{label}</small>
    <ReviewSendIsland waiting={waiting.length} routes={routing.routes} peerWarning={routing.peerWarning}
      numberOf={(id) => file?.marks.find(mark => mark.thread.id === id)?.number ?? 0}
      disabledReason={sendBlocked({ owner, reachable: canSend(port), waiting: waiting.length, unrouted: routing.unrouted.length })}
      phase={island.phase} onSend={() => void send()} />
    {error ? <small role="alert">{error}</small> : null}
  </div>;
}
