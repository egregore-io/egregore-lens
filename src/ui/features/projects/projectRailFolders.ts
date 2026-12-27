import { folderOf, isAbsolutePath } from "@/files/paths";

export function inferFolderPathFromFiles(files: FileList | File[]): string | null {
  const first = Array.from(files)[0];
  if (!first) return null;
  const fileWithPath = first as File & { path?: string };
  const nativePath = typeof fileWithPath.path === "string" ? fileWithPath.path : "";
  // The browser writes the inner part with "/", also on Windows.
  const slashed = isAbsolutePath(nativePath) && !nativePath.startsWith("/") ? nativePath.replace(/\\/g, "/") : nativePath;
  const relativePath = first.webkitRelativePath || "";
  if (nativePath && relativePath) {
    const relativeParts = relativePath.split("/").filter(Boolean);
    if (relativeParts.length > 0 && slashed.endsWith(relativePath)) {
      return nativePath.slice(0, -relativePath.length) + relativeParts[0];
    }
    const fileName = relativeParts[relativeParts.length - 1] || first.name;
    if (fileName && nativePath.endsWith(fileName)) {
      return folderOf(nativePath);
    }
  }
  if (nativePath) {
    return folderOf(nativePath);
  }
  return relativePath.split("/").filter(Boolean)[0] || null;
}

function pickFolderPathWithInput(input: HTMLInputElement | null): Promise<string | null> {
  if (!input) return Promise.resolve(null);
  return new Promise((resolve) => {
    input.value = "";
    const finish = (path: string | null) => {
      input.onchange = null;
      input.oncancel = null;
      resolve(path);
    };
    input.onchange = () => finish(input.files ? inferFolderPathFromFiles(input.files) : null);
    input.oncancel = () => finish(null);
    input.click();
  });
}

export async function pickFolderPath(
  pickNativeFolderPath: () => Promise<string | null | undefined>,
  input?: HTMLInputElement | null,
): Promise<string | null> {
  const nativePath = await pickNativeFolderPath();
  if (nativePath !== undefined) return nativePath;
  return pickFolderPathWithInput(input ?? null);
}
