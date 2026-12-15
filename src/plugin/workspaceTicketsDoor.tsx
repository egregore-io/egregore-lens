/**
 * Door for the Workspace rail's "My tickets" section: the Action Board registers
 * its compact ticket list view when loaded, and the Projects workspace rail
 * renders `WorkspaceTicketsSlot` without importing Action Board code directly.
 */
import { useSyncExternalStore, type ComponentType } from "react";

type Registration = { Component: ComponentType };

let current: Registration | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ComponentType | null {
  return current?.Component ?? null;
}

export function registerWorkspaceTicketsView(Component: ComponentType): () => void {
  const registration: Registration = { Component };
  current = registration;
  emit();
  return () => {
    if (current === registration) {
      current = null;
      emit();
    }
  };
}

export function WorkspaceTicketsSlot() {
  const View = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return View ? <View /> : null;
}
