import type { ReactNode } from "react";
import type {
  FloatingWindow,
  OpenPaneInput,
  PaneParams,
  WindowBounds,
  WorkbenchPane,
  WorkbenchSlotId,
  WorkbenchSlots,
} from "@/ui/workbench/protocol";

export type NativeWindowCommand = "minimize" | "maximize" | "close";

export type NativePaneWindowInput = {
  paneId: string;
  title?: string;
};

export type WindowPort = {
  readonly activePaneId: string | null;
  readonly floatingPanes: WorkbenchPane[];
  readonly floatingWindows: FloatingWindow[];
  readonly slots: WorkbenchSlots;

  closePane(paneId: string): void;
  closePanes(paneIds: string[]): void;
  closeFloatingWindow(windowId: string): void;
  dockFloatingWindow(
    windowId: string,
    slot: WorkbenchSlotId,
    index?: number,
  ): void;
  floatPane(paneId: string, bounds?: Partial<WindowBounds>): string;
  focusFloatingWindow(windowId: string): void;
  focusPane(paneId: string): void;
  maximizeFloatingWindow(windowId: string): void;
  minimizeFloatingWindow(windowId: string): void;
  moveFloatingWindow(windowId: string, bounds: WindowBounds): void;
  movePane(paneId: string, slot: WorkbenchSlotId, index?: number): void;
  openPane(input: OpenPaneInput): string;
  openNativePaneWindow(input: NativePaneWindowInput): Promise<void>;
  openPanes(inputs: OpenPaneInput[], closePaneIds?: string[]): string[];
  pinPane(paneId: string, pinned: boolean): void;
  updatePaneParams(paneId: string, params: PaneParams): void;

  pickFolderPath(): Promise<string | null | undefined>;
  runNativeWindowCommand(command: NativeWindowCommand): Promise<void>;
};

export type WindowPortSnapshot = Pick<
  WindowPort,
  "activePaneId" | "floatingPanes" | "floatingWindows" | "slots"
>;

export type PaneResolver = (pane: WorkbenchPane) => ReactNode;
