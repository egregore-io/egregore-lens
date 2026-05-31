import type { ComponentType } from "react";
import type { ChatPort } from "@/ports/chat/ChatPort";
import type { WindowPort } from "@/ports/windows/WindowPort";
import type {
  PaneParams,
  SlotChrome,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/ui/workbench/protocol";

export type ExtensionStatus = "installed" | "planned";

export type RestoredMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
};

export type ExtensionAssistantMessage = RestoredMessage;

export type ExtensionSource = {
  id: string;
  label: string;
  status: "manual-link" | "planned-sync";
};

export type ExtensionMeta = {
  id: string;
  name: string;
  description: string;
  status: ExtensionStatus;
  Icon: ComponentType<{ className?: string }>;
  sources?: ExtensionSource[];
};

export type ExtensionHeaderControlsProps = {
  pane: WorkbenchPane;
  updateParams: (params: PaneParams) => void;
};

export type ExtensionSurfaceRenderProps = {
  extension: RegisteredExtension;
  pane: WorkbenchPane;
  surface: ExtensionSurfaceContribution;
  updateParams: (params: PaneParams) => void;
};

export type ExtensionRailProject = {
  id: string;
  name: string;
  color?: string | null;
  icon?: string | null;
};

export type ExtensionRailRenderProps = {
  activePane: WorkbenchPane;
  contribution: ExtensionRailContribution;
  extension: RegisteredExtension;
  projects: ExtensionRailProject[];
  addProjectFolder: (project: ExtensionRailProject) => void;
  createProject: () => void;
  newChatInProject: (project: ExtensionRailProject | null) => void;
  openSurface: (
    surfaceId: string,
    params?: PaneParams,
    placement?: Partial<Pick<WorkbenchPane, "slot" | "chrome" | "title">>,
  ) => string | null;
};

export type ExtensionSurfaceContribution = {
  id: string;
  label: string;
  description: string;
  HeaderControls?: ComponentType<ExtensionHeaderControlsProps>;
  preferredChrome: SlotChrome;
  preferredSlot: WorkbenchSlotId;
  Render: ComponentType<ExtensionSurfaceRenderProps>;
};

export type ExtensionRailContribution = {
  id: string;
  label: string;
  surfaceId: string;
  Render: ComponentType<ExtensionRailRenderProps>;
};

export type RegisteredExtension = ExtensionMeta & {
  rail: ExtensionRailContribution[];
  surfaces: ExtensionSurfaceContribution[];
};

export type ExtensionRailRegistry = {
  get(contributionId: string): ExtensionRailContribution | null;
  list(): ExtensionRailContribution[];
  register(contribution: ExtensionRailContribution): void;
};

export type ExtensionSurfaceRegistry = {
  get(surfaceId: string): ExtensionSurfaceContribution | null;
  list(): ExtensionSurfaceContribution[];
  register(surface: ExtensionSurfaceContribution): void;
};

export type ExtensionPorts = {
  chat?: ChatPort;
  windows?: WindowPort;
};

export type ExtensionHost = {
  meta: ExtensionMeta;
  ports: ExtensionPorts;
  rail: ExtensionRailRegistry;
  surfaces: ExtensionSurfaceRegistry;
  dispose(): Promise<void>;
};

export type ExtensionInstaller = (host: ExtensionHost) => void;
