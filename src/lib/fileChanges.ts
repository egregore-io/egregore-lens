import { useEffect, useRef } from "react";

const CHANGED = "lens:file-changed";

/**
 * Tells of every change of a file on this computer, whoever makes it: an agent's tool, a command in a
 * terminal, another program. The computer keeps one watch for the file while anybody listens. Where there
 * is none (a phone, a web page) nothing is told.
 */
export function onFileChange(path: string, changed: () => void): () => void {
  const host = typeof window === "undefined" ? undefined : window.lensElectron;
  if (!host?.watchFile || !host.on) return () => undefined;
  const stop = host.on<{ path?: string }>(CHANGED, (event) => { if (event?.path === path) changed(); });
  host.watchFile(path, true);
  return () => {
    stop();
    host.watchFile?.(path, false);
  };
}

/** The same, and when the person comes back to Lens. */
export function onFileMoment(path: string, look: () => void): () => void {
  const stop = onFileChange(path, look);
  window.addEventListener("focus", look);
  return () => {
    stop();
    window.removeEventListener("focus", look);
  };
}

/**
 * Looks at a file when there may be something new: it changed on the disk, it can be seen again, or the
 * person comes back to Lens. A file that nobody can see is neither watched nor looked at. The first look
 * belongs to whoever opens the file.
 */
export function useFileLooks(path: string | null, onScreen: boolean, look: () => void): void {
  const latest = useRef(look);
  latest.current = look;
  const unseen = useRef<string | null>(null);
  useEffect(() => {
    if (!path) return;
    if (!onScreen) {
      unseen.current = path;
      return;
    }
    const again = () => latest.current();
    if (unseen.current === path) again();
    unseen.current = null;
    return onFileMoment(path, again);
  }, [path, onScreen]);
}
