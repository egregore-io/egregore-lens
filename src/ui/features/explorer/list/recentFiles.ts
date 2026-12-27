import { useSyncExternalStore } from "react";

export type RecentFile = Readonly<{ path: string; at: number }>;

const KEY = "lens.files.recent";
const LIMIT = 12;
const listeners = new Set<() => void>();
let shown: { raw: string | null; files: readonly RecentFile[] } = { raw: null, files: [] };

function stored(): string | null {
  try {
    return window.localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function read(): readonly RecentFile[] {
  const raw = stored();
  if (raw === shown.raw) return shown.files;
  let files: RecentFile[] = [];
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(value)) {
      files = value.filter((item): item is RecentFile =>
        typeof item?.path === "string" && item.path !== "" && Number.isFinite(item.at)).slice(0, LIMIT);
    }
  } catch {
    // An unreadable record is an empty one.
  }
  shown = { raw, files };
  return files;
}

function write(files: readonly RecentFile[]) {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(files.slice(0, LIMIT)));
  } catch {
    // Storage is optional: the list of last files is only a shortcut.
  }
  for (const listener of listeners) listener();
}

/** The file was shown: it leads the last files. */
export function rememberFile(path: string, at = Date.now()) {
  write([{ path, at }, ...read().filter((file) => file.path !== path)]);
}

/** The file has another name now, or (null) is gone. */
export function forgetFile(path: string, renamedTo: string | null = null) {
  const files = read();
  if (!files.some((file) => file.path === path)) return;
  write(files.flatMap((file) => file.path !== path ? [file] : renamedTo ? [{ ...file, path: renamedTo }] : []));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useRecentFiles(): readonly RecentFile[] {
  return useSyncExternalStore(subscribe, read, read);
}

/** "5 min ago", "Yesterday", "Monday", "3 Mar". */
export function whenOpened(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (at >= midnight) return `${Math.floor(minutes / 60)} h ago`;
  const days = Math.ceil((midnight - at) / 86_400_000);
  if (days <= 1) return "Yesterday";
  const date = new Date(at);
  return days < 7
    ? date.toLocaleDateString(undefined, { weekday: "long" })
    : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}
