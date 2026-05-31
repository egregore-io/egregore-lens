import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { NativeWindowCommand } from "@/ports/WindowPort";
import { setContextExplorerDetached } from "./contextExplorerDock";

const CONTEXT_EXPLORER_WINDOW_LABEL = "context-explorer";
const CONTEXT_EXPLORER_WINDOW_NAME = "lens-context-explorer";

export function canOpenContextExplorerWindow(): boolean {
  return (
    typeof window !== "undefined" &&
    (Boolean(window.lensElectron?.openContextExplorerWindow) ||
      isTauriRuntime() ||
      Boolean(window.open))
  );
}

export async function openContextExplorerWindow(): Promise<void> {
  setContextExplorerDetached(true);
  try {
    if (window.lensElectron?.openContextExplorerWindow) {
      await window.lensElectron.openContextExplorerWindow();
      return;
    }

    if (isTauriRuntime()) {
      const existing = await WebviewWindow.getByLabel(CONTEXT_EXPLORER_WINDOW_LABEL);
      if (existing) {
        await existing.show();
        await existing.setFocus();
        return;
      }
      new WebviewWindow(CONTEXT_EXPLORER_WINDOW_LABEL, {
        backgroundColor: "#0b0b0b",
        decorations: true,
        height: 760,
        minHeight: 560,
        minWidth: 860,
        title: "Context Explorer",
        url: contextExplorerTauriRoute(),
        visible: true,
        width: 1180,
      });
      return;
    }

    window.open(
      contextExplorerUrl(),
      CONTEXT_EXPLORER_WINDOW_NAME,
      "width=1180,height=760",
    );
  } catch (error) {
    setContextExplorerDetached(false);
    throw error;
  }
}

export async function pickFolderPath(): Promise<string | null | undefined> {
  if (typeof window === "undefined") return null;
  if (!window.lensElectron?.pickFolderPath) return undefined;
  try {
    const picked = await window.lensElectron.pickFolderPath();
    return picked?.trim() || null;
  } catch (error) {
    console.warn("[desktop] native folder picker unavailable; falling back to file input", error);
    return undefined;
  }
}

export async function runNativeWindowCommand(
  command: NativeWindowCommand,
): Promise<void> {
  if (window.lensElectron?.windowCommand) {
    await window.lensElectron.windowCommand(command);
    return;
  }

  if (isTauriRuntime()) {
    const win = getCurrentWindow();
    if (command === "minimize") await win.minimize();
    if (command === "maximize") await win.toggleMaximize();
    if (command === "close") await win.close();
    return;
  }

  if (command === "close") window.close();
}

function contextExplorerUrl(): string {
  const url = new URL(window.location.href);
  url.searchParams.set("lensWindow", "context_explorer");
  return url.toString();
}

function contextExplorerTauriRoute(): string {
  const url = new URL(window.location.href);
  url.searchParams.set("lensWindow", "context_explorer");
  return `${url.pathname}${url.search}${url.hash}`;
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
