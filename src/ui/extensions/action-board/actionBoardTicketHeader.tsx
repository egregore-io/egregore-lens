// The ticket's INDIVIDUAL header (docs/contracts/surface-frame.md; surface
// header revision 2, screens 1, 3 and 8). The frame draws it in the rail tab and in
// the pop-up: status ring and number as identity, then the assignee chip,
// the priority and the actions. The title is not in this line: the ticket
// shows it once, as its heading (gate 2 fix 7). Pop out is the frame's
// control; the ticket supplies only what it does.
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import { createContext, type ReactNode } from "react";
import { ArrowUpRight, Clock, PanelRight, Pencil, User } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import type { ShownHere } from "@/ui/workbench/frame/shownHere";
import type { SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { PRIORITY_LABEL, actionDisplayTitle, assigneeLabel, type ActionItem } from "./actionBoardModel";
import { PriorityGlyph, StatusRing } from "./ActionBoardShared";
import { wordOf } from "@/lib/boardWord";

/** Only the ticket that owns this frame publishes its metadata. Subtask cards keep their own controls. */
export const TicketFrameControls = createContext<{
  taskId: string;
  popOut?: () => void;
  keepOpen?: { kept: boolean; onToggle: () => void };
  goToActionBoard?: () => void;
  /** The pop-up's "Dock in right rail" (C-119): back to its rail tab, or into the board's. */
  dock?: () => void;
} | null>(null);

/** What an agent is told that is written to from this ticket. */
export const shownTicket = (task: ActionItem): ShownHere => ({
  words: `this ${wordOf(task.egregoreProjectId)}`,
  text: [task.ref, actionDisplayTitle(task)].filter(Boolean).join(" "),
  agent: task.assignee.type === "user" ? null : task.assignee.id,
});

export function ticketHeaderDeclaration({
  task,
  onEdit,
  editDisabled,
  ownerPicker,
  ownerChoices,
  ownerLabel,
  age,
  popOut,
  keepOpen,
  goToActionBoard,
  dock,
}: {
  task: ActionItem;
  onEdit: () => void;
  editDisabled?: string;
  ownerPicker?: ReactNode;
  ownerChoices?: ReactNode;
  /** The owner's name when the stored assignee is an agent's exact id. */
  ownerLabel?: string;
  age?: { label: string; title: string };
  popOut?: () => void;
  keepOpen?: { kept: boolean; onToggle: () => void };
  goToActionBoard?: () => void;
  dock?: () => void;
}): SurfaceHeaderDeclaration {
  const owner = ownerLabel || assigneeLabel(task.assignee);
  const title = actionDisplayTitle(task);
  return {
    identity: {
      mark: <StatusRing status={task.status} scope={task.egregoreProjectId} />,
      title: task.ref ?? title,
    },
    items: [
      {
        id: "assignee",
        label: owner || "no owner",
        content: ownerPicker,
        menuContent: ownerChoices,
        display: "chip",
        fold: 4,
        icon: owner ? <Identicon seed={agentFaceSeed(owner, task.assignee.id)} className="lens-ticket-frame-avatar" /> : <User aria-hidden="true" />,
      },
      {
        id: "priority",
        label: PRIORITY_LABEL[task.priority] ?? task.priority,
        display: "text",
        fold: 4,
        tone: task.priority === "urgent" || task.priority === "high" ? "danger" : "neutral",
        icon: <PriorityGlyph priority={task.priority} />,
      },
      ...(age ? [{ id: "age", label: age.title, fold: 2, icon: <Clock aria-hidden="true" />,
        content: <span title={age.title}>{age.label}</span> }] : []),
      { id: "edit", disabled: editDisabled, label: `Edit ${wordOf(task.egregoreProjectId)}`, kind: "tool", display: "icon", icon: <Pencil aria-hidden="true" />, onSelect: onEdit },
      ...(dock
        ? [{
            id: "dock",
            label: "Dock in right rail",
            kind: "tool" as const,
            display: "icon" as const,
            icon: <PanelRight aria-hidden="true" />,
            onSelect: dock,
          }]
        : []),
      ...(goToActionBoard
        ? [{
            id: "go-to-board",
            label: "Go to Action Board",
            kind: "tool" as const,
            display: "text" as const,
            icon: <ArrowUpRight aria-hidden="true" />,
            onSelect: goToActionBoard,
          }]
        : []),
    ],
    ...(task.ref ? { link: task.ref } : {}),
    ...(popOut ? { popOut } : {}),
    ...(keepOpen ? { keepOpen } : {}),
  };
}
