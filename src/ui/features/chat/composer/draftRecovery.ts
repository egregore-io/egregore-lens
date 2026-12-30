import { useLayoutEffect } from "react";
import { unsentShelf } from "@/lib/unsentText";
import type { ComposerDraft } from "./ComposerDraft";

// sessionStorage survives wc.reload() and is scoped to this top-level window.
// Only text is recoverable. Never replay a send, a held action or an attachment.
const prefix = "lens:draft:v1:";
const textLimit = 65_536;
// Keep checkpoints at most 250ms behind during continuous typing so combined
// with unsentText's 250ms flushStorage debounce, disk persistence stays <=500ms.
const CHECKPOINT_MAX_WAIT_MS = 250;
/** Pending debounced write cancellers keyed by draft identity so forgetDraft() prevents stale flushes. */
const pendingCancels = new Map<string, Set<() => void>>();
/** The same text on this computer: it outlives a quit and a crash, which the storage of a window does not. */
const written = unsentShelf<string>("chat:");

/** Nothing written is dropped, and nothing stands there twice. */
function together(now: string, before: string): string {
  if (!now.trim() || before.includes(now)) return before;
  return now.includes(before) ? now : `${before}\n\n${now}`;
}

export function forgetDraft(key: string) {
  if (typeof window === "undefined" || !window.lensElectron?.draftUnsafe) return;
  const cancels = pendingCancels.get(key);
  if (cancels) {
    for (const cancel of cancels) cancel();
  }
  written.keep(key, null);
  try {
    window.sessionStorage.removeItem(prefix + key);
  } catch {
    // If storage is inaccessible a stale checkpoint cannot be ruled out.
    window.lensElectron.draftUnsafe("draft-0", true);
  }
}

export function protectDraft(draft: ComposerDraft, identity: string | null) {
  if (typeof window === "undefined" || !window.lensElectron?.draftUnsafe) return;
  const signal = window.lensElectron.draftUnsafe;
  const name = identity && identity.length <= 2048 ? identity : null;
  const key = name && prefix + name;
  const initial = draft.getSnapshot();
  let stored: string | undefined;
  let blocked = false;
  let unreadable = false;
  if (key) {
    try {
      stored = window.sessionStorage.getItem(key) ?? "";
      if (stored && stored.length <= textLimit && !initial.textRevision &&
          !initial.attachments.length && !initial.submitting && !initial.held) {
        draft.setText(stored);
        // Re-assert durable persistence after reload so a still-failing localStorage re-establishes the veto.
        written.keep(name!, stored);
      }
    } catch {
      unreadable = true;
    }
  }
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let forgotten = false;
  let writeFailed = false;
  function flushCheckpoint() {
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    const { text, attachments, submitting, held } = draft.getSnapshot();
    let unsafe = submitting || held || attachments.length > 0 || unreadable;
    if (!key || text.length > textLimit) {
      writeFailed = false;
      unsafe ||= !!text;
    } else if ((stored !== text || writeFailed) && !unreadable) {
      try {
        if (text) window.sessionStorage.setItem(key, text);
        else window.sessionStorage.removeItem(key);
        stored = text;
        writeFailed = false;
        written.keep(name!, text || null);
      } catch {
        writeFailed = true;
        unsafe = true;
      }
    }
    if (unsafe !== blocked) {
      blocked = unsafe;
      signal(draft.id, blocked);
    }
  }
  function scheduleCheckpoint() {
    forgotten = false;
    const { text, attachments, submitting, held } = draft.getSnapshot();
    const immediateUnsafe =
      writeFailed || submitting || held || attachments.length > 0 || unreadable ||
      ((!key || text.length > textLimit) && !!text);
    if (immediateUnsafe !== blocked) {
      blocked = immediateUnsafe;
      signal(draft.id, blocked);
    }
    if (!key || !text || text.length > textLimit || unreadable) {
      flushCheckpoint();
      return;
    }
    if (writeTimer === null) {
      writeTimer = setTimeout(flushCheckpoint, CHECKPOINT_MAX_WAIT_MS);
    }
  }
  flushCheckpoint();
  const unsubscribe = draft.subscribe(scheduleCheckpoint);
  const flushPending = () => {
    if (writeTimer !== null) flushCheckpoint();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") flushPending();
  };
  window.addEventListener("pagehide", flushPending);
  window.addEventListener("beforeunload", flushPending);
  document.addEventListener("focusout", flushPending);
  document.addEventListener("visibilitychange", onVisibilityChange);
  let gone = false;
  if (name) {
    // What a Lens that is closed had in this chat. It is put into the box, and never sent from here.
    written.restore(name, (before) => {
      if (typeof before !== "string" || !before || before.length > textLimit) return;
      if (gone) return written.keep(name, before);
      const { text } = draft.getSnapshot();
      const both = together(text, before);
      if (both === text) return written.keep(name, text);
      if (both.length <= textLimit) {
        draft.setText(both);
        flushCheckpoint();
      }
    });
  }
  const cancelPendingWrite = () => {
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    forgotten = true;
    writeFailed = false;
    stored = "";
  };
  if (name) {
    let set = pendingCancels.get(name);
    if (!set) {
      set = new Set();
      pendingCancels.set(name, set);
    }
    set.add(cancelPendingWrite);
  }
  const stop = () => {
    gone = true;
    unsubscribe();
    window.removeEventListener("pagehide", flushPending);
    window.removeEventListener("beforeunload", flushPending);
    document.removeEventListener("focusout", flushPending);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (name) {
      const set = pendingCancels.get(name);
      set?.delete(cancelPendingWrite);
      if (set && set.size === 0) pendingCancels.delete(name);
    }
    if (!forgotten) flushCheckpoint();
    if (blocked) signal(draft.id, false);
  };
  return Object.assign(stop, { flushCheckpoint });
}

// Multiple views share one writer. Otherwise a view that unmounts between
// two edits can flush a checkpoint the surviving view thinks is still empty.
const leases = new WeakMap<ComposerDraft, Map<string | null, {
  count: number;
  stop: ReturnType<typeof protectDraft>;
}>>();

export function useDraftRecovery(
  draft: ComposerDraft | null, identity: string | null, previousIdentity?: string | null,
) {
  useLayoutEffect(() => {
    if (!draft) return;
    let views = leases.get(draft);
    if (!views) {
      views = new Map();
      leases.set(draft, views);
    }
    const lease = views.get(identity) ?? { count: 0, stop: protectDraft(draft, identity) };
    lease.count++;
    views.set(identity, lease);
    return () => {
      if (--lease.count === 0) {
        views.delete(identity);
        lease.stop?.();
      }
    };
  }, [draft, identity]);

  // Older desktop builds checkpointed a session under its tab. Only the
  // exact former viewer/tab/session may contribute text, never a held action.
  useLayoutEffect(() => {
    if (!draft || !identity || !previousIdentity || previousIdentity === identity ||
        identity.length > 2048 || !window.lensElectron?.draftUnsafe) return;

    const recover = (value: unknown) => {
      if (typeof value !== "string" || !value || value.length > textLimit) return;
      const current = draft.getSnapshot();
      const writer = leases.get(draft)?.get(identity)?.stop;
      if (!writer) {
        if (!current.textRevision) written.keep(previousIdentity, value);
        return;
      }
      if (current.textRevision || current.attachments.length || current.submitting || current.held) return;
      draft.setText(value);
      writer.flushCheckpoint();
    };
    try {
      const old = window.sessionStorage.getItem(prefix + previousIdentity);
      if (old) {
        recover(old);
        window.sessionStorage.removeItem(prefix + previousIdentity);
      }
    } catch {
      window.lensElectron.draftUnsafe(draft.id, true);
    }
    written.restore(previousIdentity, recover);
  }, [draft, identity, previousIdentity]);
}
