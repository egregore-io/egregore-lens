// Lightweight in-memory draft store for agent & protocol peek chat-in-place (T-481, T-1739).
// Drafts are keyed per resolved target and authorized scope (including node & thread where
// applicable) and survive closing/collapsing/failing until sent or explicitly discarded.
// Legacy unscoped keys can be read/migrated transparently without ever leaking across scopes.

const drafts = new Map<string, string>();
const keyListeners = new Map<string, Set<() => void>>();

function notify(key: string): void {
  const listeners = keyListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

export type ScopedPeekDraftTarget = Readonly<{
  plugin: string;
  kind: string;
  id: string;
  nodeId?: string | null;
}>;

export type ScopedPeekDraftScope = Readonly<{
  gateway?: string | null;
  projectId?: string | null;
  threadId?: string | null;
}>;

/**
 * Canonical draft key scoped by resolved target AND authorized scope (T-1739).
 * Prevents drafts in one Gateway/project/node/thread scope from ever leaking into another.
 */
export function scopedPeekDraftKey(
  target: ScopedPeekDraftTarget,
  scope?: ScopedPeekDraftScope | null,
): string {
  return JSON.stringify([
    "peek-draft-v2",
    target.plugin,
    target.kind,
    target.id,
    target.nodeId ?? "",
    scope?.gateway ?? "",
    scope?.projectId ?? "",
    scope?.threadId ?? "",
  ]);
}

export function getAgentPeekDraft(key: string | null | undefined, legacyKey?: string | null): string {
  if (!key) return "";
  const direct = drafts.get(key);
  if (direct !== undefined) return direct;
  if (legacyKey && legacyKey !== key) {
    return drafts.get(legacyKey) ?? "";
  }
  return "";
}

export function hasAgentPeekDraft(key: string | null | undefined, legacyKey?: string | null): boolean {
  return getAgentPeekDraft(key, legacyKey).trim().length > 0;
}

export function setAgentPeekDraft(
  key: string | null | undefined,
  text: string,
  legacyKey?: string | null,
): void {
  if (!key) return;
  // Clear legacy key on migration/write so stale unscoped copies do not linger.
  if (legacyKey && legacyKey !== key && drafts.has(legacyKey)) {
    drafts.delete(legacyKey);
    notify(legacyKey);
  }
  const current = drafts.get(key) ?? "";
  if (current === text) return;
  if (text === "") drafts.delete(key);
  else drafts.set(key, text);
  notify(key);
}

export function clearAgentPeekDraft(key: string | null | undefined, legacyKey?: string | null): void {
  setAgentPeekDraft(key, "", legacyKey);
}

export function subscribeAgentPeekDraft(
  key: string | null | undefined,
  listener: () => void,
  legacyKey?: string | null,
): () => void {
  if (!key) return () => undefined;
  const attach = (k: string) => {
    let listeners = keyListeners.get(k);
    if (!listeners) {
      listeners = new Set();
      keyListeners.set(k, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners!.delete(listener);
      if (!listeners!.size && keyListeners.get(k) === listeners) keyListeners.delete(k);
    };
  };
  const offPrimary = attach(key);
  const offLegacy = legacyKey && legacyKey !== key ? attach(legacyKey) : null;
  return () => {
    offPrimary();
    offLegacy?.();
  };
}

export function resetAgentPeekDraftsForTests(): void {
  const keys = [...keyListeners.keys(), ...drafts.keys()];
  drafts.clear();
  for (const key of new Set(keys)) notify(key);
}
