import type { ComponentType } from "react";
import type { ChatPort } from "@/ports/chat/ChatPort";
import type { WindowPort } from "@/ports/windows/WindowPort";
import type {
  PaneParams,
  SlotChrome,
  WorkbenchPane,
  WorkbenchSlotId,
  WorkbenchViewPaneRequest,
  WorkbenchViewSlotPolicy,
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

export type ExtensionViewContribution = {
  closeContributionIds?: readonly string[];
  exclusiveSlots?: readonly WorkbenchSlotId[];
  focusContributionId?: string;
  id: string;
  panes: readonly WorkbenchViewPaneRequest[];
  slots?: Partial<Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>>;
  title: string;
};

export type ExtensionCommandContext = {
  chat?: ChatPort;
  windows?: WindowPort;
};

export type ExtensionCommandContribution = {
  id: string;
  label: string;
  description?: string;
  run(context: ExtensionCommandContext): void | Promise<void>;
};

export type ExtensionModalRenderProps = {
  extension: RegisteredExtension;
  modal: ExtensionModalContribution;
  onClose: () => void;
  params?: PaneParams;
};

export type ExtensionModalContribution = {
  id: string;
  label: string;
  Render: ComponentType<ExtensionModalRenderProps>;
};

export type ExtensionToastContribution = {
  id: string;
  label: string;
  description?: string;
  tone?: "default" | "info" | "success" | "warning" | "danger";
};

export type ExtensionChipRenderProps = {
  chip: ExtensionChipContribution;
  extension: RegisteredExtension;
  pane?: WorkbenchPane;
};

export type ExtensionChipContribution = {
  id: string;
  label: string;
  Render?: ComponentType<ExtensionChipRenderProps>;
};

export type ExtensionDockItemRenderProps = {
  dockItem: ExtensionDockItemContribution;
  extension: RegisteredExtension;
};

export type ExtensionDockItemContribution = {
  id: string;
  label: string;
  order?: number;
  Render: ComponentType<ExtensionDockItemRenderProps>;
};

export type RegisteredExtension = ExtensionMeta & {
  chips: ExtensionChipContribution[];
  commands: ExtensionCommandContribution[];
  dockItems: ExtensionDockItemContribution[];
  modals: ExtensionModalContribution[];
  rail: ExtensionRailContribution[];
  surfaces: ExtensionSurfaceContribution[];
  toasts: ExtensionToastContribution[];
  views: ExtensionViewContribution[];
  dispose(): Promise<void>;
};

export type ExtensionCapabilityRegistry<TContribution> = {
  get(contributionId: string): TContribution | null;
  list(): TContribution[];
  register(contribution: TContribution): void;
};

export type ExtensionRailRegistry =
  ExtensionCapabilityRegistry<ExtensionRailContribution>;

export type ExtensionSurfaceRegistry =
  ExtensionCapabilityRegistry<ExtensionSurfaceContribution>;

export type ExtensionCommandRegistry =
  ExtensionCapabilityRegistry<ExtensionCommandContribution>;

export type ExtensionModalRegistry =
  ExtensionCapabilityRegistry<ExtensionModalContribution>;

export type ExtensionToastRegistry =
  ExtensionCapabilityRegistry<ExtensionToastContribution>;

export type ExtensionChipRegistry =
  ExtensionCapabilityRegistry<ExtensionChipContribution>;

export type ExtensionDockItemRegistry =
  ExtensionCapabilityRegistry<ExtensionDockItemContribution>;

export type ExtensionViewRegistry =
  ExtensionCapabilityRegistry<ExtensionViewContribution>;

export type ExtensionPorts = {
  chat?: ChatPort;
  windows?: WindowPort;
};

export type ExtensionHost = {
  chips: ExtensionChipRegistry;
  commands: ExtensionCommandRegistry;
  dockItems: ExtensionDockItemRegistry;
  meta: ExtensionMeta;
  modals: ExtensionModalRegistry;
  ports: ExtensionPorts;
  rail: ExtensionRailRegistry;
  surfaces: ExtensionSurfaceRegistry;
  toasts: ExtensionToastRegistry;
  views: ExtensionViewRegistry;
  dispose(): Promise<void>;
};

export type ExtensionInstaller = (host: ExtensionHost) => void;
