import { useSyncExternalStore, type ComponentType, type ReactElement } from "react";
import type { CaptureDraftSelection } from "@/ui/features/chat/composer/ComposerInput";

type CommentVoice = ComponentType<{ capture: CaptureDraftSelection; fallback: ReactElement }>;
let current: CommentVoice | null = null;
const listeners = new Set<() => void>();
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
};
const snapshot = () => current;

/** A plugin may insert text in a ticket draft. It never receives Send or the comment port. */
export function registerCommentVoice(component: CommentVoice) {
  current = component;
  listeners.forEach(notify => notify());
  return () => {
    if (current !== component) return;
    current = null;
    listeners.forEach(notify => notify());
  };
}

export function useCommentVoice() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Speaks into a field that is still empty. `live` gets what is heard so far, `done` the whole text. */
export function captureIntoEmpty(field: () => HTMLTextAreaElement | null, live: (text: string) => void, done: (text: string) => void): CaptureDraftSelection {
  return () => {
    const own = field();
    if (!own) return null;
    const current = () => field() === own && own.isConnected && !own.value && !own.matches(":disabled");
    return { before: "", after: "", collapsed: true, current,
      preview: text => { if (current()) live(text); },
      replace: text => {
        if (!current()) return false;
        done(text);
        live("");
        return true;
      },
    };
  };
}
