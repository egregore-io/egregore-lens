import { useOpenTiledExtensionSurface } from "../host";
import type { ActionItem } from "./actionBoardModel";

function humanFollowUpSource(source: string, sourceLabel?: string): string {
  if (sourceLabel && sourceLabel.trim()) return sourceLabel.trim();
  const clean = (source ?? "").trim();
  if (!clean || /^(?:update:upd_|board:)/i.test(clean)) return "";
  return clean;
}

type Origin = { source: string; sourceLabel?: string; author: string; body: string };

/** Starts a new ticket from something said or done on this one, linked to it. Null where none can be started. */
export function useFollowUp(item: ActionItem): ((from: Origin) => void) | null {
  const open = useOpenTiledExtensionSurface();
  if (!open || item.idea) return null;
  return ({ source, sourceLabel, author, body }) => {
    const originLabel = humanFollowUpSource(source, sourceLabel);
    open("lens.action-board", "action-board-new", {
      projectId: item.egregoreProjectId || "", project: item.project, trackId: item.trackId || "",
      followUpOf: item.id, source,
      asked_for: [author, item.ref, originLabel].filter(Boolean).join(" · ") + "\n" + body,
    });
  };
}

export function FileFollowUp({ item, label = "File follow-up", ...from }: Origin & { item: ActionItem; label?: string }) {
  const start = useFollowUp(item);
  return start && <button type="button" className="lens-task-chip lens-task-chip-action lens-ticket-event-followup"
    onClick={() => start(from)}>{label}</button>;
}
