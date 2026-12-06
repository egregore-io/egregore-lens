import type { ChatPaneBinding } from "./chatPaneBinding";
import type { ContextScopeBinding } from "./contextScopeBinding";
import type { TerminalPaneBinding } from "./terminalBinding";
import type { PaneContextBinding } from "./paneContextBinding";

export const WORKBENCH_SLOTS = ["left", "main", "right", "bottom"] as const;

export type WorkbenchSlotId = (typeof WORKBENCH_SLOTS)[number];

export type SlotChrome =
  | "rail"
  | "main"
  | "inspector"
  | "dock"
  | "floating";

export type PaneKind =
  | "chat"
  | "agents"
  | "projects"
  | "sessions"
  | "scaffolds"
  | "extensions"
  | "files"
  | "browser"
  | "mockups"
  | "context"
  | "events"
  | "tool-detail"
  | "workflow"
  | "shell"
  | "terminal"
  | "logs"
  | "auxiliary"
  | "picker"
  | "settings"
  | "profiles"
  | "page"
  | "extension";

export type PaneParams = Record<string, unknown>;

export type SurfaceDirection =
  | "state"
  | "control"
  | "bidirectional";

export type SurfaceAssociation =
  | {
      type: "scaffold";
      scaffoldKey:
        | "file_manager"
        | "shell"
        | "internal_notes"
        | "task_list"
        | string;
      sessionId?: string;
      appspace?: string;
      role: "projector" | "controller" | "context" | "companion";
      direction: SurfaceDirection;
    }
  | {
      type: "project";
      projectId: string;
      role: "home" | "coding" | "review" | "planning" | "reference";
    }
  | {
      type: "workspace-resource";
      resourceId: string;
      rootPath?: string;
      role: "primary" | "supporting" | "reference" | "intake";
    }
  | {
      type: "session";
      sessionId: string;
      role: "primary" | "companion" | "observer";
    }
  | {
      type: "artifact";
      artifactId: string;
      role: "preview" | "source" | "output" | "reference";
    };

export type WorkbenchPane = {
  id: string;
  slot: WorkbenchSlotId;
  chrome: SlotChrome;
  kind: PaneKind;
  title: string;
  active: boolean;
  closable?: boolean;
  componentId?: string;
  extensionId?: string;
  extensionSurfaceId?: string;
  params?: PaneParams;
  presentation?: "chat" | "view" | "inspector";
  pinned?: boolean;
  sessionId?: string;
  chatBinding?: ChatPaneBinding;
  /** C16 descriptive pane context, threaded read-only for display/diagnostics. */
  paneContextBinding?: PaneContextBinding;
  /** C17 execution/read context, threaded read-only for data/control access. */
  contextScopeBinding?: ContextScopeBinding;
  /** C18 durable terminal endpoint, threaded read-only for the terminal renderer. */
  terminalBinding?: TerminalPaneBinding;
  associations?: SurfaceAssociation[];
  surfaceId?: string;
};

export type WindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type OpenPaneInput = Omit<WorkbenchPane, "active" | "id"> & {
  id?: string;
  focus?: boolean;
};

// State of a LIVE floating surface overlay (LayoutPort's FloatingOverlay), kept
// here next to WindowBounds. The dead pane-float windowing subsystem that once
// also used it has been removed; this remains the surface-floating layer's type.
export type FloatingWindowState = "normal" | "minimized" | "maximized" | "snapped";

export type WorkbenchSlots = Record<WorkbenchSlotId, WorkbenchPane[]>;

export function createEmptySlots(): WorkbenchSlots {
  return {
    bottom: [],
    left: [],
    main: [],
    right: [],
  };
}

export function defaultChromeForSlot(slot: WorkbenchSlotId): SlotChrome {
  if (slot === "left") return "rail";
  if (slot === "right") return "inspector";
  if (slot === "bottom") return "dock";
  return "main";
}
