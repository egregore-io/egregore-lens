import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type {
  LensImageAttachmentWriteInput,
  LensNativePaneWindowInput,
  LensNativeWindowCommand,
} from "../LensRuntimeContract";
import { isTauriRuntime } from "./nativeBackend";
import { nativeSurfaceStateFragment, validateNativeSurfaceState } from "@/ui/workbench/contracts/nativeSurfaceState";

export async function pickFolderPath(): Promise<string | null | undefined> {
  if (typeof window === "undefined") return null;
  if (!window.lensElectron?.pickFolderPath) return undefined;
  try {
    const picked = await window.lensElectron.pickFolderPath();
    return picked?.trim() || null;
  } catch (error) {
    console.warn(
      "[desktop] native folder picker unavailable; falling back to file input",
      error,
    );
    return undefined;
  }
}

export async function pickImageFilePath(): Promise<string | null | undefined> {
  if (typeof window === "undefined") return null;
  if (!window.lensElectron?.pickImageFilePath) return undefined;
  try {
    const picked = await window.lensElectron.pickImageFilePath();
    return picked?.trim() || null;
  } catch (error) {
    console.warn("[desktop] native image picker unavailable", error);
    return undefined;
  }
}

export function getPathForFile(file: File): string | null {
  if (typeof window === "undefined") return null;
  try {
    const electronPath = window.lensElectron?.getPathForFile?.(file);
    if (electronPath?.trim()) return electronPath.trim();
  } catch (error) {
    console.warn("[desktop] file path extraction unavailable", error);
  }
  if (import.meta.env.DEV) {
    const testOverrides = (window as typeof window & {
      __lensAttachmentPathByName?: Record<string, string>;
    }).__lensAttachmentPathByName;
    const testPath = testOverrides?.[file.name];
    if (testPath?.trim()) return testPath.trim();
  }
  const legacyPath = (file as File & { path?: string }).path;
  return legacyPath?.trim() || null;
}

export async function writeImageAttachment(
  input: LensImageAttachmentWriteInput,
): Promise<string | null | undefined> {
  if (typeof window === "undefined") return null;
  if (!window.lensElectron?.writeImageAttachment) return undefined;
  try {
    const written = await window.lensElectron.writeImageAttachment(input);
    return written?.trim() || null;
  } catch (error) {
    console.warn("[desktop] image attachment write unavailable", error);
    return undefined;
  }
}

export async function runNativeWindowCommand(
  command: LensNativeWindowCommand,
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
  surfaceState,
  title,
  sessionId,
  chatBinding,
  params,
  associations,
  bounds,
}: LensNativePaneWindowInput): Promise<void> {
  const windowTitle = title?.trim() || "Lens";
  const transfer = surfaceState === undefined ? undefined : validateNativeSurfaceState(surfaceState);
  if (window.lensElectron?.openPaneWindow) {
    if (transfer && window.lensElectron.nativePaneStateTransferVersion !== 1) {
      throw new Error("Restart Lens before detaching to enable state transfer.");
    }
    const opened = await window.lensElectron.openPaneWindow({
      paneId,
      ...(transfer ? { surfaceState: transfer } : {}),
      title: windowTitle,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(chatBinding !== undefined ? { chatBinding } : {}),
      ...(params !== undefined ? { params } : {}),
      ...(associations !== undefined ? { associations } : {}),
      ...(bounds !== undefined ? { bounds } : {}),
    });
    if (transfer && opened?.stateTransferVersion !== 1) {
      throw new Error("The native host did not confirm state transfer. Restart Lens before detaching.");
    }
    return;
  }

  if (!isTauriRuntime()) throw new Error("Native windows are unavailable.");

  const label = nativePaneWindowLabel(transfer?.surfaceId ?? paneId);
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    if (transfer) throw new Error("A native window already owns this surface.");
    await existing.setFocus();
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const webview = new WebviewWindow(label, {
      title: windowTitle,
      url: `/?${nativePaneWindowSearch(
        paneId,
        windowTitle,
        sessionId,
        chatBinding,
        params,
        associations,
      )}${transfer ? `#${nativeSurfaceStateFragment(transfer)}` : ""}`,
      width: bounds?.width ?? 980,
      height: bounds?.height ?? 720,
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

function nativePaneWindowSearch(
  paneId: string,
  title: string,
  sessionId?: string,
  chatBinding?: LensNativePaneWindowInput["chatBinding"],
  params?: Record<string, unknown>,
  associations?: LensNativePaneWindowInput["associations"],
): string {
  const search = new URLSearchParams({ window: "pane", pane: paneId, title });
  if (sessionId) search.set("session", sessionId);
  if (chatBinding) {
    try {
      search.set("chatBinding", JSON.stringify(chatBinding));
    } catch {
      // skip un-serializable chat binding
    }
  }
  if (params) {
    try {
      search.set("params", JSON.stringify(params));
    } catch {
      // skip un-serializable params
    }
  }
  if (associations && associations.length > 0) {
    try {
      search.set("assoc", JSON.stringify(associations));
    } catch {
      // skip un-serializable associations
    }
  }
  return search.toString();
}

function nativePaneWindowLabel(paneId: string): string {
  if (paneId === "context_explorer") return "context-explorer";
  return `pane-${paneId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}
