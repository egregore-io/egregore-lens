import { useLayoutEffect } from "react";

type Authority = { gatewayUrl: string; agentId: string; sessionId: string; node?: string | null };

// Presentation only: a hold can precede the exact lane's first render. Never
// transfer the request to another session (including a live successor).
const listeners = new Set<() => void>();
let pending: { key: string; timer: ReturnType<typeof setTimeout> } | null = null;
function keyFor(a: Authority, epoch: number) {
  return JSON.stringify([epoch, a.gatewayUrl, a.agentId, a.sessionId, a.node ?? null]);
}
function clear() {
  if (!pending) return;
  clearTimeout(pending.timer);
  pending = null;
  for (const event of ["pointerdown", "keydown", "popstate", "pagehide"])
    window.removeEventListener(event, clear, true);
}
export function requestAgentSheet(authority: Authority, epoch: number) {
  clear();
  pending = { key: keyFor(authority, epoch), timer: setTimeout(clear, 5000) };
  for (const event of ["pointerdown", "keydown", "popstate", "pagehide"])
    window.addEventListener(event, clear, true);
  for (const consume of [...listeners]) consume();
}

export function useAgentSheetIntent(authority: Authority | null, epoch: number, open: () => void) {
  useLayoutEffect(() => {
    if (!authority) return;
    function consume() {
      if (!authority || pending?.key !== keyFor(authority, epoch)) return;
      clear();
      open();
    }
    listeners.add(consume);
    consume();
    return () => { listeners.delete(consume); };
  }, [authority, epoch, open]);
}
