import { ClipboardList } from "lucide-react";
import type { ExtensionHost, ExtensionMeta } from "@/ports/ExtensionPort";
import {
  ActionBoardHeaderControls,
  ActionBoardSurface,
} from "./ActionBoardSurface";

export const ACTION_BOARD_EXTENSION_META: ExtensionMeta = {
  id: "lens.action-board",
  name: "Action Board",
  description:
    "A local persisted board for human, agent, workflow, and Linear-linked action items.",
  status: "installed",
  Icon: ClipboardList,
  sources: [
    { id: "linear", label: "Linear", status: "manual-link" },
    { id: "ticktick", label: "TickTick", status: "planned-sync" },
  ],
};

export function registerActionBoardExtension(host: ExtensionHost): void {
  host.surfaces.register({
    id: "action-board",
    label: "Action Board",
    description:
      "List, Kanban, Calendar, and Projects views over persisted action items.",
    HeaderControls: ActionBoardHeaderControls,
    preferredChrome: "main",
    preferredSlot: "main",
    Render: ActionBoardSurface,
  });
}
