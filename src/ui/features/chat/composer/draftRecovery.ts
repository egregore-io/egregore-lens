import { useLayoutEffect } from "react";
import type { ComposerDraft } from "./ComposerDraft";

// sessionStorage survives wc.reload() and is scoped to this top-level window.
// Only text is recoverable. Never replay a send, a held action or an attachment.
const prefix = "lens:draft:v1:";
const textLimit = 65_536;

export function forgetDraft(key: string) {
  if (typeof window === "undefined" || !window.lensElectron?.draftUnsafe) return;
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
  const key = identity && identity.length <= 2048 ? prefix + identity : null;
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
  return () => {
    unsubscribe();
    if (blocked) signal(draft.id, false);
  };
}

export function useDraftRecovery(draft: ComposerDraft | null, identity: string | null) {
  useLayoutEffect(() => draft ? protectDraft(draft, identity) : undefined, [draft, identity]);
}
