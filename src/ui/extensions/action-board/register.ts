import { ClipboardList } from "lucide-react";
import type { ExtensionHost, ExtensionMeta } from "@/ports";
import { registerWorkspaceTicketsView } from "@/ui/extensions/host";
import {
  ActionBoardDetailSurface,
  ActionBoardHeaderControls,
  ActionBoardSurface,
  ActionBoardTaskSurface,
} from "./ActionBoardSurface";
import { registerActionBoardDashboardWidget } from "./ActionBoardDashboardWidget";
import { ActionBoardDecisionSurface } from "./ActionBoardDecisionSurface";
import { ActionBoardNewSurface } from "./ActionBoardCreation";
import { ActionBoardRail } from "./ActionBoardRail";
import { createActionBoardProjectIntegration } from "./ActionBoardProjectIntegration";
import { registerTicketPopupOverlay } from "./ActionBoardTicketPopup";
import { WorkspaceTickets } from "./WorkspaceTickets";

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
  registerTicketPopupOverlay();
  registerWorkspaceTicketsView(WorkspaceTickets);
  registerActionBoardDashboardWidget(host);
  host.projectIntegrations.register(createActionBoardProjectIntegration());
  host.rail.register({
    id: "action-board-rail",
    label: "Action Board",
    surfaceId: "action-board",
    Render: ActionBoardRail,
  });
  host.surfaces.register({
    id: "action-board",
    railBehavior: "available",
    label: "Action Board",
    description:
      "List, Kanban, Calendar, and Projects views over persisted action items.",
    HeaderControls: ActionBoardHeaderControls,
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    // Route params read by getActionBoardRouteState: filter, project,
    // projectId, q, track, view. These identify the user's current board view
    // so Back/Forward restores the same filter/search/project/track state.
    // A discussion deep link identifies its task by the persisted taskRef.
    // "detail" is a transient command param (consumed to open the detail
    // panel) and must NOT be restorable.
    restorableParams: ["filter", "project", "projectId", "q", "track", "view", "taskRef"],
    Render: ActionBoardSurface,
  });
  host.surfaces.register({
    id: "action-board-new",
    label: "New ticket",
    description: "Create a ticket on the current project board.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    restorableParams: ["projectId", "project", "trackId"],
    Render: ActionBoardNewSurface,
  });
  host.surfaces.register({
    id: "action-board-task",
    label: "Action Board task",
    description: "A task and its linked comment thread.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    restorableParams: ["taskRef", "threadRef"],
    Render: ActionBoardTaskSurface,
  });
  // A decision's comment tile opens here: the decision by its D-<n>, at a thread.
  host.surfaces.register({
    id: "action-board-decision",
    label: "Action Board decision",
    description: "A decision and its comment threads.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    restorableParams: ["decisionRef", "threadRef"],
    Render: ActionBoardDecisionSurface,
  });
  host.surfaces.register({
    id: "action-board-detail",
    label: "Action",
    description: "Detail editor for the selected action item.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "exclusive",
    companionOf: "action-board",
    Render: ActionBoardDetailSurface,
  });
}
