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
  | "explorer"
  | "context"
  | "events"
  | "tool-detail"
  | "workflow"
  | "shell"
  | "auxiliary"
  | "picker"
  | "settings"
  | "profiles"
  | "page"
  | "extension";

export type PaneParams = Record<string, unknown>;

export type SurfaceBindingMode =
  | "follow-active-session"
  | "pinned-session";

export type SurfaceDirection =
  | "state"
  | "control"
  | "bidirectional";

export type SurfaceBinding = {
  surfaceId: string;
  sessionId: string;
  appspace?: string;
  scaffoldKey?: string;
  mode: SurfaceBindingMode;
  direction: SurfaceDirection;
};

export type SurfaceBindingDescriptor = Omit<SurfaceBinding, "sessionId"> & {
  sessionId?: string | null;
};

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
  pinned?: boolean;
  sessionId?: string;
  associations?: SurfaceAssociation[];
  surfaceBinding?: SurfaceBindingDescriptor;
  surfaceId?: string;
};

export function resolveSurfaceBinding(
  descriptor: SurfaceBindingDescriptor | undefined,
  fallbackSessionId?: string | null,
): SurfaceBinding | null {
  if (!descriptor) return null;
  const sessionId =
    descriptor.mode === "pinned-session"
      ? descriptor.sessionId
      : descriptor.sessionId ?? fallbackSessionId;
  if (!sessionId) return null;
  return {
    ...descriptor,
    sessionId,
  };
}

export type WindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type OpenPaneInput = Omit<WorkbenchPane, "active" | "id"> & {
  floatingBounds?: Partial<WindowBounds>;
  floating?: boolean;
  id?: string;
  focus?: boolean;
};

export type FloatingWindowState = "normal" | "minimized" | "maximized" | "snapped";

export type FloatingWindow = {
  id: string;
  paneId: string;
  title: string;
  bounds: WindowBounds;
  state: FloatingWindowState;
  zIndex: number;
  alwaysOnTop?: boolean;
};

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
