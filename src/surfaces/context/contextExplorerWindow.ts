import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { setContextExplorerDetached } from "./contextExplorerDock";

const CONTEXT_EXPLORER_WINDOW_LABEL = "context-explorer";
const CONTEXT_EXPLORER_WINDOW_NAME = "lens-context-explorer";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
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
        title: "Context Explorer",
        url: contextExplorerTauriRoute(),
        width: 1180,
        height: 760,
        minWidth: 860,
        minHeight: 560,
        decorations: true,
        visible: true,
        backgroundColor: "#0b0b0b",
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
