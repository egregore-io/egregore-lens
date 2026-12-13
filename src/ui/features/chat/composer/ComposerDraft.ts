import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ChatInput } from "@/ports/chat/ChatPort";
import {
  revokeAttachmentPreview,
  type ComposerImageAttachment,
} from "../attachments/useImageAttachment";

let nextDraftId = 0;

/** A pane owns this volatile draft across temporary composer unmounts. */
export class ComposerDraft {
  /** This draft's own id, unique in the window. */
  readonly id = `draft-${++nextDraftId}`;
  /** The host that owns this draft (set by the host that created it). */
  ownerId = "";
  /** The send attempt this draft has in flight, if any. */
  attemptId: string | null = null;
  private attemptCount = 0;
  private listeners = new Set<() => void>();
  private retired = false;
  voiceContext?: ChatInput["voiceContext"];
  private state = {
    text: "",
    attachments: [] as ComposerImageAttachment[],
    textRevision: 0,
    submitting: false,
    /** T-969: an attachment error belongs to the draft (session) it was raised for. */
    attachmentError: null as string | null,
  };

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<typeof this.state>) {
    if (this.retired) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  setText(text: string) {
    this.voiceContext = undefined;
    this.update({ text, textRevision: this.state.textRevision + 1 });
  }

  addAttachment(attachment: ComposerImageAttachment) {
    if (this.retired) {
      revokeAttachmentPreview(attachment);
      return;
    }
    this.update({ attachments: [...this.state.attachments, attachment] });
  }

  removeAttachment(id: string) {
    const attachment = this.state.attachments.find(item => item.id === id);
    if (!attachment) return;
    revokeAttachmentPreview(attachment);
    this.update({ attachments: this.state.attachments.filter(item => item !== attachment) });
  }

  setAttachmentError(attachmentError: string | null) {
    if (this.state.attachmentError === attachmentError) return;
    this.update({ attachmentError });
  }

  setSubmitting(submitting: boolean) {
    if (!submitting) this.attemptId = null;
    this.update({ submitting });
  }

  /** Start a send attempt: mark this draft as sending and return the exact
   *  witness (host/draft/attempt) the send carries to the session mint. */
  beginAttempt(): string {
    this.attemptId = `${this.ownerId || "host"}/${this.id}/${++this.attemptCount}`;
    this.update({ submitting: true });
    return this.attemptId;
  }

  dispose() {
    this.voiceContext = undefined;
    this.retired = true;
    this.state.attachments.forEach(revokeAttachmentPreview);
    this.state = { text: "", attachments: [], textRevision: this.state.textRevision + 1, submitting: false, attachmentError: null };
    this.listeners.clear();
  }
}

/**
 * T-910 story 2 (a tab owns its chat): the ONE per-chat draft registry, for
 * every chat composer in Lens (native sessions and plugin chats alike).
 *
 * A registry is scoped to an owner object (a plugin's UI instance, or the
 * native chat panes' scope below) and has two tiers:
 *   - `seats`: the drafts of chats that are mounted right now, by key;
 *   - `retained`: drafts kept after their chat unmounted (a tab switched
 *     away, moved to another pane, or closed), most recent last, capped.
 * A key names the chat it belongs to (its surface id, or its exact session
 * identity), so a draft moves with its tab and a reopened chat gets its own
 * draft back. The entry types are the owner's: a plugin may keep extra
 * per-draft state next to the ComposerDraft.
 */
export type ComposerDraftRegistry<Seat, Retained> = {
  readonly seats: Map<string, Seat>;
  readonly retained: Map<string, Retained>;
  /** Keep `entry` under `key` as the most recent retained draft; the oldest
   *  beyond the cap are evicted (and released through `evict`). */
  retain(key: string, entry: Retained): void;
};

export const MAX_RETAINED_COMPOSER_DRAFTS = 16;

const draftRegistries = new WeakMap<object, ComposerDraftRegistry<unknown, unknown>>();

export function composerDraftRegistry<Seat, Retained>(
  scope: object,
  options: { cap?: number; evict?(entry: Retained): void } = {},
): ComposerDraftRegistry<Seat, Retained> {
  const existing = draftRegistries.get(scope);
  if (existing) return existing as ComposerDraftRegistry<Seat, Retained>;
  const cap = options.cap ?? MAX_RETAINED_COMPOSER_DRAFTS;
  const seats = new Map<string, Seat>();
  const retained = new Map<string, Retained>();
  const registry: ComposerDraftRegistry<Seat, Retained> = {
    seats,
    retained,
    retain(key, entry) {
      const previous = retained.get(key);
      retained.delete(key);
      if (previous !== undefined && previous !== entry) options.evict?.(previous);
      retained.set(key, entry);
      while (retained.size > cap) {
        const oldest = retained.keys().next();
        if (oldest.done) break;
        const evicted = retained.get(oldest.value);
        retained.delete(oldest.value);
        if (evicted !== undefined) options.evict?.(evicted);
      }
    },
  };
  draftRegistries.set(scope, registry as ComposerDraftRegistry<unknown, unknown>);
  return registry;
}

// ---------------------------------------------------------------------------
// Native chat panes: one draft per chat (or per draft visit), seated by the
// composer hosts that show it and retained when the last of them unmounts.

type NativeSeat = { draft: ComposerDraft; hosts: Set<string> };

const NATIVE_DRAFT_SCOPE = {};

function nativeDrafts(): ComposerDraftRegistry<NativeSeat, ComposerDraft> {
  installDetachedHandOff();
  return composerDraftRegistry<NativeSeat, ComposerDraft>(NATIVE_DRAFT_SCOPE, {
    evict: (draft) => draft.dispose(),
  });
}

function draftHasContent(draft: ComposerDraft): boolean {
  const snapshot = draft.getSnapshot();
  return snapshot.text.length > 0 || snapshot.attachments.length > 0 || snapshot.submitting ||
    snapshot.attachmentError !== null;
}

/** Release `hostId`'s seat on `key`: the last host out retains a draft with
 *  content (under the retained cap) and disposes an empty one. */
function releaseSeat(registry: ComposerDraftRegistry<NativeSeat, ComposerDraft>, key: string, hostId: string) {
  const seat = registry.seats.get(key);
  if (!seat) return;
  seat.hosts.delete(hostId);
  if (seat.hosts.size > 0) return;
  registry.seats.delete(key);
  if (draftHasContent(seat.draft)) registry.retain(key, seat.draft);
  else seat.draft.dispose();
}

/** The session key a draft visit's first send minted: same chat, `session:<id>`. */
function mintedKeyFor(draftKey: string, sessionId: string): string | null {
  const match = /^(.*\u0000)draft:\d+$/.exec(draftKey);
  return match ? `${match[1]}session:${sessionId}` : null;
}

let detachedHandOffInstalled = false;

/**
 * nel P2 (story 2): a draft whose host is gone (its tab switched away or closed while
 * `sessions.create` was in flight) is retained, and no host listens for the mint any
 * more. The registry itself moves that retained draft to the session the send minted, so
 * a refused detached send restores there, not into the old `draft:` key. Mounted hosts
 * keep handing off their own seated drafts (Composer), as before.
 */
function installDetachedHandOff(): void {
  if (detachedHandOffInstalled || typeof window === "undefined") return;
  detachedHandOffInstalled = true;
  const onMinted = (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: unknown; attemptId?: unknown }>).detail;
    const sessionId = typeof detail?.sessionId === "string" ? detail.sessionId : "";
    const attemptId = typeof detail?.attemptId === "string" ? detail.attemptId : "";
    if (!sessionId || !attemptId) return;
    const registry = nativeDrafts();
    for (const [key, draft] of registry.retained) {
      if (draft.attemptId !== attemptId) continue;
      const toKey = mintedKeyFor(key, sessionId);
      if (!toKey || registry.seats.has(toKey) || registry.retained.has(toKey)) return;
      registry.retained.delete(key);
      registry.retain(toKey, draft);
      return;
    }
  };
  window.addEventListener("lens:new-chat-created", onMinted);
  window.addEventListener("lens:draft-session-minted", onMinted);
}

let nextHostId = 0;

export type ComposerDrafts = {
  /** The draft of the chat (or draft visit) `key`: the seated one, else the
   *  retained one, else a new one (seeded with `seedText`). */
  draftFor(key: string, seedText?: string): ComposerDraft;
  /** Move the draft of THIS host whose in-flight send is exactly `attemptId`
   *  to `toKey` (the session that send minted). Another host's attempt, an
   *  attempt no draft here still has in flight, or a `toKey` that already has
   *  a draft is never claimed. */
  handOff(attemptId: string, toKey: string): boolean;
};

/**
 * A native composer host's view of the registry. The host seats each key it
 * shows; when the host unmounts its seats are released, and a draft with
 * content (text, images or a send in flight) is retained for its chat.
 */
export function useComposerDrafts(): ComposerDrafts {
  const hostIdRef = useRef<string | null>(null);
  if (!hostIdRef.current) hostIdRef.current = `host-${++nextHostId}`;
  const keysRef = useRef(new Set<string>());
  // The key this host shows now (the last draftFor of a render).
  const shownKeyRef = useRef<string | null>(null);
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    const hostId = hostIdRef.current!;
    const keys = keysRef.current;
    return () => {
      aliveRef.current = false;
      // Deferred so a development remount (effects run twice) keeps them.
      queueMicrotask(() => {
        if (aliveRef.current) return;
        const registry = nativeDrafts();
        for (const key of keys) releaseSeat(registry, key, hostId);
        keys.clear();
      });
    };
  }, []);
  // nel P2 (story 2): a host that retargets (the main pane following another
  // session) without unmounting releases the seats it no longer shows once the
  // retarget commits, exactly as an unmount would: an empty draft goes, one with
  // content is retained under the cap.
  useLayoutEffect(() => {
    const shown = shownKeyRef.current;
    const keys = keysRef.current;
    if (shown === null || keys.size <= 1) return;
    const registry = nativeDrafts();
    for (const key of [...keys]) {
      if (key === shown) continue;
      releaseSeat(registry, key, hostIdRef.current!);
      keys.delete(key);
    }
  });
  const draftFor = useCallback((key: string, seedText?: string) => {
    const registry = nativeDrafts();
    const hostId = hostIdRef.current!;
    keysRef.current.add(key);
    shownKeyRef.current = key;
    const seat = registry.seats.get(key);
    if (seat) {
      seat.hosts.add(hostId);
      return seat.draft;
    }
    let draft = registry.retained.get(key);
    if (draft) {
      registry.retained.delete(key);
    } else {
      draft = new ComposerDraft();
      if (seedText) draft.setText(seedText);
    }
    draft.ownerId = hostId;
    registry.seats.set(key, { draft, hosts: new Set([hostId]) });
    return draft;
  }, []);
  const handOff = useCallback((attemptId: string, toKey: string) => {
    const hostId = hostIdRef.current!;
    if (!attemptId.startsWith(`${hostId}/`)) return false;
    const registry = nativeDrafts();
    if (registry.seats.has(toKey) || registry.retained.has(toKey)) return false;
    for (const [key, seat] of registry.seats) {
      if (seat.draft.attemptId !== attemptId || !seat.hosts.has(hostId)) continue;
      registry.seats.delete(key);
      registry.seats.set(toKey, seat);
      keysRef.current.add(toKey);
      return true;
    }
    return false;
  }, []);
  return useMemo(() => ({ draftFor, handOff }), [draftFor, handOff]);
}

/** Test inspection: every native draft, seated or retained, with its state. */
export function inspectComposerDrafts(): Array<{
  key: string;
  text: string;
  attachments: number;
  submitting: boolean;
  seated: boolean;
}> {
  const registry = nativeDrafts();
  const describe = (key: string, draft: ComposerDraft, seated: boolean) => {
    const snapshot = draft.getSnapshot();
    return {
      key,
      text: snapshot.text,
      attachments: snapshot.attachments.length,
      submitting: snapshot.submitting,
      seated,
    };
  };
  return [
    ...[...registry.seats].map(([key, seat]) => describe(key, seat.draft, true)),
    ...[...registry.retained].map(([key, draft]) => describe(key, draft, false)),
  ];
}

/** Tests only: drop every native draft (seated and retained). */
export function resetComposerDraftsForTests(): void {
  const registry = nativeDrafts();
  for (const seat of registry.seats.values()) seat.draft.dispose();
  for (const draft of registry.retained.values()) draft.dispose();
  registry.seats.clear();
  registry.retained.clear();
}
