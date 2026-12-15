import { useEffect, useRef, useState } from "react";
import { useLensRuntimeOptional } from "../../../runtime";
import { currentBoardVisit, isBoardVisitCurrent } from "./actionBoardStore";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";

/** An agent preference, not a pause on the displayed ticket. */
export function AgentNudges({ agentId, projectId }: { agentId: string; projectId?: string | null }) {
  const board = useLensRuntimeOptional()?.actionItems;
  const ownerDisplay = useTicketOwnerDisplay();
  const displayName = ownerDisplay(projectId, agentId).name || agentId;
  const [refresh, retry] = useState(0);
  const [snapshot, set] = useState<{ paused: boolean; untilMs: number | null }>();
  const [pending, busy] = useState(false);
  const [failed, fail] = useState(false);
  const lock = useRef(false);
  const generation = useRef(0);
  const visit = currentBoardVisit();
  useEffect(() => {
    if (!board?.getNudgePause || !board.setNudgePause) return;
    set(undefined);
    fail(false);
    let live = true;
    const read = () => {
      if (document.hidden || lock.current) return;
      const attempt = ++generation.current;
      board.getNudgePause!(agentId).then(result => {
        if (!live || attempt !== generation.current) return;
        if (result.agentId !== agentId || typeof result.paused !== "boolean") throw new Error();
        set(result);
        fail(false);
      }).catch(() => { if (live && attempt === generation.current) fail(true); });
    };
    read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      live = false;
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [board, agentId, refresh, visit?.generation]);
  useEffect(() => {
    if (pending || failed || !snapshot?.untilMs || !snapshot.paused) return;
    const timer = setTimeout(() => retry(n => n + 1), Math.min(2147483647, Math.max(1000, snapshot.untilMs - Date.now())));
    return () => clearTimeout(timer);
  }, [snapshot, pending, failed]);
  if (!board?.getNudgePause || !board.setNudgePause) return null;
  async function toggle() {
    if (lock.current || !snapshot || !visit || board !== visit.door || !isBoardVisitCurrent(visit)) return;
    lock.current = true;
    ++generation.current;
    busy(true);
    try {
      const paused = !snapshot.paused;
      const result = await board.setNudgePause!({ agentId, paused });
      if (!result.ok || result.agentId !== agentId || result.paused !== paused) throw new Error();
      if (isBoardVisitCurrent(visit)) set(result);
    } catch {
      if (isBoardVisitCurrent(visit)) fail(true);
    } finally {
      lock.current = false;
      busy(false);
    }
  }
  return failed ? <p role="alert">Could not confirm idle nudges. <button type="button"
    onClick={() => { fail(false); set(undefined); retry(n => n + 1); }}>Retry</button></p>
    : <button type="button" className="lens-task-chip lens-task-chip-action" disabled={!snapshot || pending}
      onClick={() => void toggle()}>{snapshot?.paused ? "Resume" : "Pause"} idle nudges for {displayName}</button>;
}
