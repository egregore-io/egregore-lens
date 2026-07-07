import type { ReactNode } from "react";
import type {
  ChatPaneBinding,
  OpenPaneInput,
  PaneParams,
  SurfaceUpdateOptions,
  WorkbenchPane,
  WorkbenchSlotId,
  WorkbenchSlots,
} from "@/ui/workbench/protocol";

export type NativeWindowCommand = "minimize" | "maximize" | "close";

export type NativePaneWindowInput = {
  paneId: string;
  title?: string;
  chatBinding?: ChatPaneBinding;
};

export type WindowPort = {
  readonly activePaneId: string | null;
  readonly slots: WorkbenchSlots;

  closePane(paneId: string): void;
  closePanes(paneIds: string[]): void;
  focusPane(paneId: string): void;
  movePane(paneId: string, slot: WorkbenchSlotId, index?: number): void;
  openPane(input: OpenPaneInput): string;
  openNativePaneWindow(input: NativePaneWindowInput): Promise<void>;
  openPanes(inputs: OpenPaneInput[], closePaneIds?: string[]): string[];
  pinPane(paneId: string, pinned: boolean): void;
  updatePaneParams(
    paneId: string,
    params: PaneParams,
    options?: SurfaceUpdateOptions,
  ): void;

  pickFolderPath(): Promise<string | null | undefined>;
  runNativeWindowCommand(command: NativeWindowCommand): Promise<void>;
};

export type WindowPortSnapshot = Pick<
  WindowPort,
  "activePaneId" | "slots"
>;

export type PaneResolver = (pane: WorkbenchPane) => ReactNode;
