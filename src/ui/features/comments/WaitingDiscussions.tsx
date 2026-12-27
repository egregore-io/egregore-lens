// One quiet line while discussions in Nexus still have to follow what changed on
// the Board: an agent that got a new link, or a decision that was decided.
import "./comment-threads.css";
import { useEffect, useState } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";

export function WaitingDiscussions({ projectId, decisionId }: { projectId: string; decisionId?: never } | { decisionId: string; projectId?: never }) {
  const runtime = useLensRuntimeOptional();
  const ask = runtime?.projects?.waitingDiscussions;
  const comments = runtime?.comments;
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!ask) return;
    let active = true;
    let turn = 0;
    const look = async () => {
      // Whoever may not ask, like the phone, has nothing to show.
      const mine = ++turn;
      const { projects, decisions } = await ask().catch(() => ({ projects: [] as string[], decisions: [] as string[] }));
      if (!active || mine !== turn) return;
      setWaiting(projectId === undefined ? decisions.includes(decisionId) : projects.includes(projectId));
    };
    void look();
    // They wait after a change on the Board, and have followed once the discussions changed.
    const changed = () => void look();
    const stop = comments?.subscribeChanges?.(changed);
    const board = [LENS_ACTION_ITEMS_REFRESH_EVENT, LENS_PROJECTS_REFRESH_EVENT];
    for (const name of board) window.addEventListener(name, changed);
    return () => {
      active = false;
      stop?.();
      for (const name of board) window.removeEventListener(name, changed);
    };
  }, [ask, comments, projectId, decisionId]);
  if (!waiting) return null;
  return (
    <p className="lens-comments-waiting" role="status">
      {projectId === undefined ? "Its discussions still have to follow this decision." : "Discussions still have to follow an agent's new link."} Lens keeps trying.
    </p>
  );
}
