import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { NativePaneWindowInput, NativeWindowCommand } from "@/ports";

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

export async function openNativePaneWindow({
  paneId,
  title,
}: NativePaneWindowInput): Promise<void> {
  const windowTitle = title?.trim() || "Lens";
  if (window.lensElectron?.openPaneWindow) {
    await window.lensElectron.openPaneWindow({ paneId, title: windowTitle });
    return;
  }

  if (!isTauriRuntime()) return;

  const label = nativePaneWindowLabel(paneId);
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.setFocus();
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const webview = new WebviewWindow(label, {
      title: windowTitle,
      url: `/?window=pane&pane=${encodeURIComponent(paneId)}&title=${encodeURIComponent(windowTitle)}`,
      width: 980,
      height: 720,
      minWidth: 560,
      minHeight: 420,
      decorations: false,
    });
    void webview.once("tauri://created", () => resolve());
    void webview.once("tauri://error", (event) => {
      reject(new Error(String(event.payload)));
    });
  });
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function nativePaneWindowLabel(paneId: string): string {
  if (paneId === "context_explorer") return "context-explorer";
  return `pane-${paneId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}
