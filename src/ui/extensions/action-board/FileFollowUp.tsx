import { useOpenTiledExtensionSurface } from "../host";
import type { ActionItem } from "./actionBoardModel";

export function FileFollowUp({ item, source, author, body }: {
  item: ActionItem; source: string; author: string; body: string;
}) {
  const open = useOpenTiledExtensionSurface();
  if (!open || item.idea) return null;
  return <button type="button" className="lens-task-chip lens-task-chip-action"
    onClick={() => open("lens.action-board", "action-board-new", {
      projectId: item.egregoreProjectId || "", project: item.project, trackId: item.trackId || "",
      followUpOf: item.id, source,
      asked_for: [author, item.ref, source].filter(Boolean).join(" · ") + "\n" + body,
    })}>File follow-up</button>;
}
