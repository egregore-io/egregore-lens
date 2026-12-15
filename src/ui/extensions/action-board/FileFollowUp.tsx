import { useOpenTiledExtensionSurface } from "../host";
import type { ActionItem } from "./actionBoardModel";

function humanFollowUpSource(source: string, sourceLabel?: string): string {
  if (sourceLabel && sourceLabel.trim()) return sourceLabel.trim();
  const clean = (source ?? "").trim();
  if (!clean || /^(?:update:upd_|board:)/i.test(clean)) return "";
  return clean;
}

export function FileFollowUp({ item, source, sourceLabel, author, body }: {
  item: ActionItem; source: string; sourceLabel?: string; author: string; body: string;
}) {
  const open = useOpenTiledExtensionSurface();
  if (!open || item.idea) return null;
  const originLabel = humanFollowUpSource(source, sourceLabel);
  return <button type="button" className="lens-task-chip lens-task-chip-action lens-ticket-event-followup"
    onClick={() => open("lens.action-board", "action-board-new", {
      projectId: item.egregoreProjectId || "", project: item.project, trackId: item.trackId || "",
      followUpOf: item.id, source,
      asked_for: [author, item.ref, originLabel].filter(Boolean).join(" · ") + "\n" + body,
    })}>File follow-up</button>;
}
