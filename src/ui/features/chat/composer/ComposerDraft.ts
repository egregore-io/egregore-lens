import { forgetDraft } from "./draftRecovery";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ChatInput } from "@/ports/chat/ChatPort";
import {
  ATTACHMENT_NOTICE_MS,
  revokeAttachmentPreview,
  type ComposerImageAttachment,
} from "../attachments/useImageAttachment";
import { registerTabStateCarrier } from "@/stores/workbench/windows/tabStateCarriers";
import { egregoreSessionIdFromTargetBinding } from "@/ui/workbench/protocol/chatPaneBinding";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";

let nextDraftId = 0;
let nextQueuedId = 0;

/** A send made while the chat could not take it yet (the phone reconnecting
 *  behind a read-only offline view). The box is already clear; it goes out
 *  once, in order, through the normal send path when the chat is back. */
export type QueuedSend = {
  readonly id: string;
  readonly text: string;
  readonly attachments: readonly ComposerImageAttachment[];
  readonly lookedAt?: Readonly<{ words: string; link: string }> | null;
  readonly voiceContext?: ChatInput["voiceContext"];
};

/** A pane owns this volatile draft across temporary composer unmounts. */
export class ComposerDraft {
  /** This draft's own id, unique in the window. */
  readonly id = `draft-${++nextDraftId}`;
  /** The host that owns this draft (set by the host that created it). */
  ownerId = "";
  /** The send attempt this draft has in flight, if any. */
  attemptId: string | null = null;
  private attemptCount = 0;
  /** Sends from this draft still waiting for their acknowledgement. Lens
   *  never holds a send, so several can be out at once. */
  private sendsOut = 0;
  private listeners = new Set<() => void>();
  private retired = false;
  private attachmentTimer?: ReturnType<typeof setTimeout>;
  voiceContext?: ChatInput["voiceContext"];
  private state = {
    text: "",
    attachments: [] as ComposerImageAttachment[],
    textRevision: 0,
    submitting: false,
    /** an attachment error belongs to the draft (session) it was raised for. */
    attachmentError: null as string | null,
    /** the rule: sends made while the phone was reconnecting,
     *  oldest first. Each goes out once, in order, when the chat is back. */
    queued: [] as readonly QueuedSend[],
    /** True while anything is queued. */
    held: false,
    /** A composer is sending the queue now; no other may start a second
     *  flush. Subscribers hear it clear, so a remounted composer resumes. */
    flushing: false,
  };

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private modelAsks = new Set<() => void>();
  /** The composer that shows this draft opens its model picker when asked. */
  onModelAsk = (open: () => void) => {
    this.modelAsks.add(open);
    return () => { this.modelAsks.delete(open); };
  };
  askForModels = () => { for (const open of this.modelAsks) open(); };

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
    this.setAttachmentError(null);
    this.update({ attachments: this.state.attachments.filter(item => item !== attachment) });
  }

  setAttachmentError(attachmentError: string | null) {
    if (this.retired) return;
    clearTimeout(this.attachmentTimer);
    if (attachmentError) {
      this.attachmentTimer = setTimeout(() => this.setAttachmentError(null), ATTACHMENT_NOTICE_MS);
    }
    if (this.state.attachmentError === attachmentError) return;
    this.update({ attachmentError });
  }

  private setQueued(queued: readonly QueuedSend[]) {
    this.update({ queued, held: queued.length > 0 });
  }

  setFlushing(flushing: boolean) {
    if (this.state.flushing === flushing) return;
    this.update({ flushing });
  }

  /** Queue a send behind any already queued. */
  enqueue(send: Omit<QueuedSend, "id">): QueuedSend {
    const queued: QueuedSend = { ...send, id: `queued-${++nextQueuedId}` };
    if (this.retired) {
      queued.attachments.forEach(revokeAttachmentPreview);
      return queued;
    }
    this.setQueued([...this.state.queued, queued]);
    return queued;
  }

  /** Take the oldest queued send to send it; it leaves the queue first, so it
   *  can never go out twice. */
  takeQueued(): QueuedSend | undefined {
    const [first, ...rest] = this.state.queued;
    if (first) this.setQueued(rest);
    return first;
  }

  /** Put a send that could not leave back at the head of the queue. */
  requeue(send: QueuedSend) {
    if (this.retired) return;
    this.setQueued([send, ...this.state.queued.filter(item => item.id !== send.id)]);
  }

  /** Cancel a queued send: its text and attachments come back to the box. */
  cancelQueued(id: string) {
    const send = this.state.queued.find(item => item.id === id);
    if (!send) return;
    this.setQueued(this.state.queued.filter(item => item !== send));
    const current = this.state.text;
    this.setText(!send.text.trim() ? current : current.trim() ? `${send.text}\n\n${current}` : send.text);
    this.restoreAttachments(send.attachments);
  }

  setSubmitting(submitting: boolean) {
    if (!submitting) this.attemptId = null;
    this.sendsOut = submitting ? Math.max(1, this.sendsOut) : 0;
    this.update({ submitting });
  }

  /** One send from this draft settled; the draft is busy while any other is out. */
  endAttempt(attemptId: string | undefined) {
    this.sendsOut = Math.max(0, this.sendsOut - 1);
    if (attemptId && this.attemptId === attemptId) this.attemptId = null;
    if (this.sendsOut === 0) this.attemptId = null;
    this.update({ submitting: this.sendsOut > 0 });
  }

  /** Take attachments out of the draft at Send without releasing them: the
   *  send owns them until it settles. */
  takeAttachments(ids: readonly string[]): ComposerImageAttachment[] {
    const taken = this.state.attachments.filter(item => ids.includes(item.id));
    if (taken.length) this.update({ attachments: this.state.attachments.filter(item => !taken.includes(item)) });
    return taken;
  }

  /** A failed send gives its attachments back, ahead of any added since. */
  restoreAttachments(items: readonly ComposerImageAttachment[]) {
    if (!items.length) return;
    if (this.retired) {
      items.forEach(revokeAttachmentPreview);
      return;
    }
    this.update({ attachments: [...items, ...this.state.attachments] });
  }

  /** Start a send attempt: mark this draft as sending and return the exact
   *  witness (host/draft/attempt) the send carries to the session mint. */
  beginAttempt(): string {
    this.attemptId = `${this.ownerId || "host"}/${this.id}/${++this.attemptCount}`;
    this.sendsOut += 1;
    this.update({ submitting: true });
    return this.attemptId;
  }

  dispose() {
    clearTimeout(this.attachmentTimer);
    this.voiceContext = undefined;
    this.retired = true;
    this.sendsOut = 0;
    this.state.attachments.forEach(revokeAttachmentPreview);
    for (const send of this.state.queued) send.attachments.forEach(revokeAttachmentPreview);
    this.state = { text: "", attachments: [], textRevision: this.state.textRevision + 1, submitting: false, attachmentError: null, queued: [], held: false, flushing: false };
    this.listeners.clear();
  }
}

/**
 * story 2 (a tab owns its chat): the ONE per-chat draft registry, for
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
  installWindowCarrier();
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

/** The exact session a native chat tab shows, if any. */
function nativeTabSessionId(surface: SurfaceInstance): string | null {
  const sessionId = surface.sessionId?.trim() || egregoreSessionIdFromTargetBinding(surface.chatBinding) || "";
  return sessionId || null;
}

function draftKeysOf(registry: ComposerDraftRegistry<NativeSeat, ComposerDraft>, surface: SurfaceInstance): string[] {
  const sessionId = nativeTabSessionId(surface);
  if (!sessionId) return [];
  const suffix = `\u0000session:${sessionId}`;
  return [...new Set([...registry.seats.keys(), ...registry.retained.keys()])].filter((key) => key.endsWith(suffix));
}

let windowCarrierInstalled = false;

/**
 * (story 4): a native chat tab moving to another OS window takes its draft. The
 * session-keyed draft text travels; the destination retains it under the same key (the
 * chat's composer there picks it up), and the source lets go of its copy. Images stay
 * behind: their previews belong to this window's renderer.
 */
function installWindowCarrier(): void {
  if (windowCarrierInstalled) return;
  windowCarrierInstalled = true;
  registerTabStateCarrier({
    id: "native-drafts",
    export(surface) {
      const registry = nativeDrafts();
      const drafts = draftKeysOf(registry, surface)
        .map((key) => {
          const draft = registry.seats.get(key)?.draft ?? registry.retained.get(key);
          const text = draft?.getSnapshot().text ?? "";
          return text ? { key, text } : null;
        })
        .filter((entry): entry is { key: string; text: string } => entry !== null);
      return drafts.length > 0 ? drafts : undefined;
    },
    import(_surface, value) {
      if (!Array.isArray(value)) return;
      const registry = nativeDrafts();
      for (const entry of value) {
        const key = typeof entry?.key === "string" ? entry.key : "";
        const text = typeof entry?.text === "string" ? entry.text : "";
        if (!key || !text || registry.seats.has(key)) continue;
        const draft = new ComposerDraft();
        draft.setText(text);
        registry.retain(key, draft);
      }
    },
    release(surface) {
      const registry = nativeDrafts();
      for (const key of draftKeysOf(registry, surface)) {
        forgetDraft("native:" + key);
        registry.seats.delete(key);
        const retained = registry.retained.get(key);
        registry.retained.delete(key);
        retained?.dispose();
      }
    },
  });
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

// Registered with the module, so a window that has not shown a composer yet can still
// take a draft arriving with a tab from another window.
installWindowCarrier();
