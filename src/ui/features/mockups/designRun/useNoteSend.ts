import { useRef, useState } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useLensRuntimeOptional } from "@/runtime";
import { canSend } from "@/ui/features/comments/sendComment";
import { reviewSendReportLines, sendReviewItems } from "@/ui/features/explorer/review/sendReviewNote";
import { reviewSnapshotItems } from "@/ui/features/explorer/review/sendReviewSnapshot";
import { sendBlocked } from "../sendBlocked";
import { useMockupOwner } from "../useMockupOwner";
import type { RunNote } from "./designRunNotes";

/** Sends what waits on one note, from the note's own card. */
export function useNoteSend(note: RunNote, sourceAgent: string | null) {
  const { path, file = null } = note;
  const api = useLensRuntimeOptional()?.comments?.review;
  const port = useRuntimeCommentsPort();
  const owner = useMockupOwner({ path, file, sourceAgent, hasDrafts: true });
  const { project, standalone, delivery } = owner;
  const reachable = Boolean(api) && canSend(port);
  const elsewhere = file && (file.project_id ?? null) !== (standalone ? null : project);
  const blocked = elsewhere ? "Open its project to send it" : sendBlocked({ owner, reachable, waiting: 0, unrouted: 0 });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Closed at the click itself: a second one before the next draw must not send again.
  const running = useRef(false);
  /** True when every one of them was taken. */
  const send = async (): Promise<boolean> => {
    if (running.current || blocked || !api || !file || !canSend(port)) return false;
    running.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const report = await sendReviewItems({ api, port, path, delivery, items: reviewSnapshotItems(file.marks).filter(({ mark }) => mark.thread.id === note.threadId) });
      const { problems } = reviewSendReportLines(report);
      if (problems.length) setProblem(problems.join(" "));
      return !report.untaken?.length;
    } catch (reason) {
      setProblem(humanErrorMessage(reason, "Could not send it."));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { blocked, busy, problem, send };
}
export type NoteSend = ReturnType<typeof useNoteSend>;
