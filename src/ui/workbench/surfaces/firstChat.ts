import { useSyncExternalStore, type ComponentType } from "react";

let page: ComponentType | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function registerFirstChat(component: ComponentType) {
  page = component;
  listeners.forEach(listener => listener());
  return () => {
    if (page !== component) return;
    page = null;
    listeners.forEach(listener => listener());
  };
}

export function useFirstChat() {
  return useSyncExternalStore(subscribe, () => page, () => null);
}
