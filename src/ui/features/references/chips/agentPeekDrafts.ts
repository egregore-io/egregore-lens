// Lightweight in-memory draft store for agent peek chat-in-place (T-481).
// Drafts are keyed per resolved agent peek key and survive closing/collapsing
// the card until sent or explicitly cleared.

const drafts = new Map<string, string>();
const keyListeners = new Map<string, Set<() => void>>();

function notify(key: string): void {
  const listeners = keyListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

export function getAgentPeekDraft(key: string | null | undefined): string {
  if (!key) return "";
  return drafts.get(key) ?? "";
}

export function hasAgentPeekDraft(key: string | null | undefined): boolean {
  return getAgentPeekDraft(key).trim().length > 0;
}

export function setAgentPeekDraft(key: string | null | undefined, text: string): void {
  if (!key) return;
  const current = drafts.get(key) ?? "";
  if (current === text) return;
  if (text === "") drafts.delete(key);
  else drafts.set(key, text);
  notify(key);
}

export function clearAgentPeekDraft(key: string | null | undefined): void {
  setAgentPeekDraft(key, "");
}

export function subscribeAgentPeekDraft(key: string | null | undefined, listener: () => void): () => void {
  if (!key) return () => undefined;
  let listeners = keyListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    keyListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners!.delete(listener);
    if (!listeners!.size && keyListeners.get(key) === listeners) keyListeners.delete(key);
  };
}

export function resetAgentPeekDraftsForTests(): void {
  const keys = [...keyListeners.keys(), ...drafts.keys()];
  drafts.clear();
  for (const key of new Set(keys)) notify(key);
}
