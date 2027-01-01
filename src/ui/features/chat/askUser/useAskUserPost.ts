import { useState, useSyncExternalStore } from "react";

// Pinning or collapsing remounts a body. Keep an in-flight post attached
// to the owning conversation, set and question until the chat send settles.
const pending = new Set<string>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notify() {
  for (const listener of listeners) listener();
}

export function useAskUserPost(key: string) {
  const sending = useSyncExternalStore(subscribe, () => pending.has(key));
  const [failed, setFailed] = useState(false);
  /** Whether it went. */
  async function post(send: () => Promise<void>): Promise<boolean> {
    if (pending.has(key)) return false;
    pending.add(key);
    setFailed(false);
    notify();
    try {
      await send();
      return true;
    } catch {
      setFailed(true);
      return false;
    } finally {
      pending.delete(key);
      notify();
    }
  }
  return { sending, failed, post };
}
