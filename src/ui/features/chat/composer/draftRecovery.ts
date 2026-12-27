import { useLayoutEffect } from "react";
import { unsentShelf } from "@/lib/unsentText";
import type { ComposerDraft } from "./ComposerDraft";

// sessionStorage survives wc.reload() and is scoped to this top-level window.
// Only text is recoverable. Never replay a send, a held action or an attachment.
const prefix = "lens:draft:v1:";
const textLimit = 65_536;
/** The same text on this computer: it outlives a quit and a crash, which the storage of a window does not. */
const written = unsentShelf<string>("chat:");

/** Nothing written is dropped, and nothing stands there twice. */
function together(now: string, before: string): string {
  if (!now.trim() || before.includes(now)) return before;
  return now.includes(before) ? now : `${before}\n\n${now}`;
}

export function forgetDraft(key: string) {
  if (typeof window === "undefined" || !window.lensElectron?.draftUnsafe) return;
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
  function checkpoint() {
    const { text, attachments, submitting, held } = draft.getSnapshot();
    let unsafe = submitting || held || attachments.length > 0 || unreadable;
    if (!key || text.length > textLimit) {
      unsafe ||= !!text;
    } else if (stored !== text && !unreadable) {
      try {
        if (text) window.sessionStorage.setItem(key, text);
        else window.sessionStorage.removeItem(key);
        stored = text;
        written.keep(name!, text || null);
      } catch {
        unsafe = true;
      }
    }
    if (unsafe !== blocked) {
      blocked = unsafe;
      signal(draft.id, blocked);
    }
  }
  checkpoint();
  const unsubscribe = draft.subscribe(checkpoint);
  let gone = false;
  if (name) {
    // What a Lens that is closed had in this chat. It is put into the box, and never sent from here.
    written.restore(name, (before) => {
      if (typeof before !== "string" || !before || before.length > textLimit) return;
      if (gone) return written.keep(name, before);
      const { text } = draft.getSnapshot();
      const both = together(text, before);
      if (both === text) return written.keep(name, text);
      if (both.length <= textLimit) draft.setText(both);
    });
  }
  return () => {
    gone = true;
    unsubscribe();
    if (blocked) signal(draft.id, false);
  };
}

export function useDraftRecovery(draft: ComposerDraft | null, identity: string | null) {
  useLayoutEffect(() => draft ? protectDraft(draft, identity) : undefined, [draft, identity]);
}
