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
