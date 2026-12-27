// The one place that knows how a path is written on each system: "/folder/file", "C:\folder\file",
// "C:/folder/file", "\\server\share\file" and "~/file". A path is read by how it is written, not by the
// system Lens runs on: a phone or another computer can show a path of a third one.
// `location.ts` holds the strict form that comments are stored by.

const onDrive = (path: string) => /^[A-Za-z]:/.test(path);
const onShare = (path: string) => path.startsWith("\\\\");
const onWindows = (path: string) => onDrive(path) || onShare(path);
/** A backslash separates in it. Anywhere else it is a letter of a name. */
const backslashes = (path: string) => onWindows(path) || path.startsWith("~\\");

/** Says where it is by itself, on any system. */
export function isAbsolutePath(path: string | null | undefined): path is string {
  return typeof path === "string" && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/][^\\/]/.test(path));
}

/** In the home folder of the computer the files are on. Only that computer knows where it is. */
export const isHomePath = (path: string) => /^~[\\/]/.test(path);

/** A path as it was typed or pasted, without the quotes and line ends that came with it. */
export function typedPath(text: string): string | null {
  const plain = text.trim().replace(/^(["'])(.*)\1$/, "$2");
  return isAbsolutePath(plain) || isHomePath(plain) ? plain : null;
}

const hasControls = (path: string) => /[\u0000-\u001f\u007f]/.test(path);
const hasDots = (path: string, separator: RegExp | string) => path.split(separator).some((part) => part === "." || part === "..");

/** A full path on a disk of this computer, with nothing in it that could name another place. */
export function isAbsoluteLocalPath(path: string): boolean {
  return isAbsolutePath(path) && !path.startsWith("//") && !onShare(path) && !hasControls(path) && !hasDots(path, onWindows(path) ? /[\\/]/ : "/");
}

/** The same for a path in the home folder. */
export const isPlainHomePath = (path: string) => isHomePath(path) && !hasControls(path) && !hasDots(path, /[\\/]/);

/** The separator this folder's own paths are written with. */
export function separatorOf(folder: string): "/" | "\\" {
  return backslashes(folder) && folder.includes("\\") ? "\\" : "/";
}

/** The folder without a separator at its end; the root of a disk keeps its own. */
export function trimFolder(folder: string): string {
  if (/^([A-Za-z]:)?[\\/]+$/.test(folder)) return folder.replace(/([\\/])[\\/]+$/, "$1");
  return folder.replace(backslashes(folder) ? /[\\/]+$/ : /\/+$/, "");
}

/** `folder` with a separator at its end: what the paths of its contents begin with. */
export function insideOf(folder: string): string {
  const trimmed = trimFolder(folder);
  return /[\\/]$/.test(trimmed) ? trimmed : trimmed + separatorOf(folder);
}

/** One key per place: Windows writes a place in any case and with either separator. */
export const placeKey = (path: string) => onWindows(path) ? path.replace(/\\/g, "/").toLowerCase() : path;

/** The full paths among these that are not `path`, in whatever spelling. */
export const otherPlaces = (paths: readonly string[], path: string | null) =>
  paths.filter((other) => isAbsolutePath(other) && (path === null || placeKey(other) !== placeKey(path)));

export function isInside(path: string, folder: string): boolean {
  const start = placeKey(insideOf(folder));
  const whole = placeKey(path);
  return whole.startsWith(start) && whole.length > start.length;
}

/** `name` in `folder`, written as the folder is. */
export const joinPath = (folder: string, name: string) => insideOf(folder) + name;

const lastSeparator = (path: string) =>
  backslashes(path) ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/");

/** The last part. */
export function fileNameOf(path: string): string {
  const trimmed = trimFolder(path);
  return trimmed.slice(lastSeparator(trimmed) + 1) || trimmed;
}

/** The folder something is in, or null for the root of a disk and for a bare name. */
export function folderOf(path: string): string | null {
  const trimmed = trimFolder(path);
  const at = lastSeparator(trimmed);
  if (at < 0 || at === trimmed.length - 1) return null;
  const folder = trimmed.slice(0, at);
  return folder === "" || /^[A-Za-z]:$/.test(folder) ? trimmed.slice(0, at + 1) : folder;
}

/** Whether two spellings are one place. */
export const samePlace = (a: string, b: string) => placeKey(trimFolder(a)) === placeKey(trimFolder(b));

/** The parts of a path, without the root's own separators: ["C:", "folder", "file"]. */
export const partsOf = (path: string) => path.split(backslashes(path) ? /[\\/]/ : "/").filter(Boolean);

const driveOf = /^\/?[A-Za-z]:[\\/]/;

/** A full path as an address carries it: "/C:/folder/file". "C:" would be read as a scheme there. */
export const addressPathOf = (path: string) =>
  driveOf.test(path) ? `/${path.replace(/^\//, "").replace(/[\\/]+/g, "/")}` : path;

/** The path an address carries, written as its system writes it: "C:\folder\file". */
export const pathOfAddress = (address: string) =>
  driveOf.test(address) ? address.replace(/^\//, "").replace(/[\\/]+/g, "\\") : address;

/** A folder as this computer writes one, for the words beside a field. */
export const exampleFolder = (platform = globalThis.navigator?.platform ?? "") =>
  /^Win/i.test(platform) ? "C:\\Users\\you\\project" : /^Mac/i.test(platform) ? "/Users/you/project" : "/home/you/project";
