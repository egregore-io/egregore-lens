import { useEffect, useMemo, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";

/** Native panes can expose a folder only for a confirmed roster identity.
 * An exact details result from another runtime/visit is never reusable. */
export function useNativeSessionShellFolder(sessionId: string | null | undefined): string | undefined {
  const runtime = useLensRuntimeOptional();
  const owner = useMemo(() => ({ runtime, sessionId }), [runtime, sessionId]);
  const [read, setRead] = useState<{ owner: typeof owner; folder: string }>();
  useEffect(() => {
    const { runtime, sessionId } = owner;
    if (!runtime || typeof runtime.sessions?.getDetails !== "function" || !sessionId ||
      sessionId === "." || sessionId === ".." || /[/\\\u0000-\u001f\u007f]/.test(sessionId)) return;
    let cancelled = false;
    void Promise.resolve().then(() => runtime.sessions.getDetails(sessionId)).then((details) => {
      const folder = details?.directory;
      if (!cancelled && details?.exists === true && details.session_id === sessionId &&
        typeof folder === "string" && folder.startsWith("/") && !folder.startsWith("//") &&
        folder.endsWith("/" + sessionId) && !/[\u0000-\u001f\u007f]/.test(folder)) {
        setRead({ owner, folder });
      }
    }).catch(() => {
      // An unread folder supplies no fallback; the shell control fails closed.
    });
    return () => { cancelled = true; };
  }, [owner]);
  return read?.owner === owner ? read.folder : undefined;
}
