import type { ComponentType } from "react";
import type { ChatPort } from "@/ports/ChatPort";
import type { WindowPort } from "@/ports/WindowPort";
import type {
  PaneParams,
  SlotChrome,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/workbench/protocol";

export type ExtensionStatus = "installed" | "planned";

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

export type ExtensionSurfaceContribution = {
  id: string;
  label: string;
  description: string;
  HeaderControls?: ComponentType<ExtensionHeaderControlsProps>;
  preferredChrome: SlotChrome;
  preferredSlot: WorkbenchSlotId;
  Render: ComponentType<ExtensionSurfaceRenderProps>;
};

export type RegisteredExtension = ExtensionMeta & {
  surfaces: ExtensionSurfaceContribution[];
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
  surfaces: ExtensionSurfaceRegistry;
  dispose(): Promise<void>;
};

export type ExtensionInstaller = (host: ExtensionHost) => void;
