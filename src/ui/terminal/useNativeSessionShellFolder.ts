import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";

/** Native panes can expose a folder only for a confirmed roster identity.
 * An exact details result from another runtime/visit is never reusable. */
export function useNativeSessionShellFolder(sessionId: string | null | undefined) {
  const runtime = useLensRuntimeOptional();
  const owner = useMemo(() => {
    if (!runtime || typeof runtime.sessions?.getDetails !== "function" || !sessionId ||
      sessionId === "." || sessionId === ".." || /[/\\\u0000-\u001f\u007f]/.test(sessionId)) return;
    return { runtime, sessionId };
  }, [runtime, sessionId]);
  const currentOwner = useRef(owner);
  const currentAttempt = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ owner: typeof owner; attempt: number; folder: string }>();
  useLayoutEffect(() => {
    currentOwner.current = owner;
    return () => { currentOwner.current = undefined; };
  }, [owner]);
  const retry = useCallback(() => {
    if (owner && currentOwner.current === owner) setAttempt(++currentAttempt.current);
  }, [owner]);
  useEffect(() => {
    if (!owner) return;
    const { runtime, sessionId } = owner;
    let cancelled = false;
    const isCurrent = () => !cancelled && currentOwner.current === owner && currentAttempt.current === attempt;
    void Promise.resolve().then(() => {
      if (isCurrent()) return runtime.sessions.getDetails(sessionId);
    }).then((details) => {
      const folder = details?.directory;
      if (isCurrent() && details?.exists === true && details.session_id === sessionId &&
        typeof folder === "string" && folder.startsWith("/") && !folder.startsWith("//") &&
        folder.endsWith("/" + sessionId) && !/[\u0000-\u001f\u007f]/.test(folder)) {
        setRead({ owner, attempt, folder });
      }
    }).catch(() => {
      // An unread folder supplies no fallback; the shell control fails closed.
    });
    return () => { cancelled = true; };
  }, [owner, attempt]);
  return {
    folder: read && read.owner === owner && read.attempt === attempt ? read.folder : undefined,
    retry: owner ? retry : undefined,
  };
}
