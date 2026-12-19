import type {
  LensCreateLocalFileResult,
  LensFileAttachmentWriteInput,
  LensImageAttachmentWriteInput,
  LensNativeWindowCommand,
} from "../LensRuntimeContract";
import { isTauriRuntime } from "./nativeBackend";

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

export async function pickFilePath(): Promise<string | null | undefined> {
  if (typeof window === "undefined" || !window.lensElectron?.pickFilePath) return undefined;
  try {
    const picked = await window.lensElectron.pickFilePath();
    // Do not trim a real filename selected by the user.
    return typeof picked === "string" && picked.length > 0 ? picked : null;
  } catch (error) {
    console.warn("[desktop] native file picker unavailable", error);
    return undefined;
  }
}

export async function createLocalFile(startDirectory?: string): Promise<LensCreateLocalFileResult> {
  if (typeof window === "undefined" || !window.lensElectron?.createLocalFile) {
    return { status: "unavailable" };
  }
  try {
    return await window.lensElectron.createLocalFile(startDirectory);
  } catch {
    return { status: "failed" };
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

export async function writeFileAttachment(
  input: LensFileAttachmentWriteInput,
): Promise<string | null | undefined> {
  if (typeof window === "undefined") return null;
  if (!window.lensElectron?.writeFileAttachment) return undefined;
  const payload = window.lensElectron.supportsChunkedFileUpload
    ? input
    : {
        name: input.name,
        mimeType: input.mimeType,
        bytes: input.bytes ?? (input.file ? await input.file.arrayBuffer() : undefined),
      };
  const written = await window.lensElectron.writeFileAttachment(payload);
  return written?.trim() || null;
}

export async function runNativeWindowCommand(
  command: LensNativeWindowCommand,
): Promise<void> {
  if (window.lensElectron?.windowCommand) {
    await window.lensElectron.windowCommand(command);
    return;
  }

  if (isTauriRuntime()) {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    if (command === "minimize") await win.minimize();
    if (command === "maximize") await win.toggleMaximize();
    if (command === "close") await win.close();
    return;
  }

  if (command === "close") window.close();
}
