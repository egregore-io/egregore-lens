// The ticket's INDIVIDUAL header (docs/contracts/surface-frame.md; surface
// header v2, screens 1, 3 and 8). The frame draws it in the rail tab and in
// the pop-up: status ring and number as identity, then the title (it leaves
// first when narrow), the assignee chip, the priority and Edit. Pop out is
// the frame's control; the ticket supplies only what it does.
import { useMemo, type RefObject } from "react";
import { Pencil, User } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import {
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
} from "@/ui/workbench/frame/surfaceHeader";
import { actionDisplayTitle, assigneeLabel, type ActionItem } from "./actionBoardModel";
import { PriorityGlyph, StatusRing } from "./ActionBoardShared";

export function ticketHeaderDeclaration({
  task,
  onEdit,
  popOut,
  keepOpen,
}: {
  task: ActionItem;
  onEdit: () => void;
  popOut?: () => void;
  keepOpen?: { kept: boolean; onToggle: () => void };
}): SurfaceHeaderDeclaration {
  const owner = assigneeLabel(task.assignee);
  const title = actionDisplayTitle(task);
  return {
    identity: {
      mark: <StatusRing status={task.status} scope={task.egregoreProjectId} />,
      title: task.ref ?? title,
    },
    items: [
      { id: "title", label: title, display: "text", fold: 1, grow: true },
      {
        id: "assignee",
        label: owner || "no owner",
        display: "chip",
        fold: 4,
        icon: owner ? <Identicon seed={owner} className="lens-ticket-frame-avatar" /> : <User aria-hidden="true" />,
      },
      {
        id: "priority",
        label: task.priority,
        display: "text",
        fold: 4,
        tone: task.priority === "urgent" || task.priority === "high" ? "danger" : "neutral",
        icon: <PriorityGlyph priority={task.priority} />,
      },
      { id: "edit", label: "Edit ticket", kind: "tool", display: "icon", icon: <Pencil aria-hidden="true" />, onSelect: onEdit },
    ],
    ...(task.ref ? { link: task.ref } : {}),
    ...(popOut ? { popOut } : {}),
    ...(keepOpen ? { keepOpen } : {}),
  };
}

/**
 * Declare the ticket's header to the frame it is drawn in. Edit runs the
 * ticket's own Edit (the same control the card uses), so editing stays one
 * code path. Returns true when a frame draws it.
 */
export function useTicketFrameHeader({
  task,
  panel,
  popOut,
  keepOpen,
}: {
  task: ActionItem | null;
  panel: RefObject<HTMLElement | null>;
  popOut?: () => void;
  keepOpen?: { kept: boolean; onToggle: () => void };
}): boolean {
  const decl = useMemo(
    () =>
      task
        ? ticketHeaderDeclaration({
            task,
            onEdit: () => panel.current?.querySelector<HTMLButtonElement>(".lens-board-detail-edit")?.click(),
            popOut,
            keepOpen,
          })
        : null,
    [task, panel, popOut, keepOpen],
  );
  return useSurfaceHeader(decl);
}
