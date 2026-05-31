import { getCurrentWindow } from "@tauri-apps/api/window";
import type { NativeWindowCommand } from "@/ports";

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

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
