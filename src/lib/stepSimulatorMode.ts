import { useSyncExternalStore } from "react";

const STORAGE_KEY = "lens.stepSimulator.enabled";
const listeners = new Set<() => void>();

let enabled = readInitialValue();

export function setStepSimulatorMode(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next ? "true" : "false");
  } catch {
    // localStorage is only a convenience for dev sessions.
  }
  for (const listener of listeners) listener();
}

export function getStepSimulatorMode(): boolean {
  return enabled;
}

export function useStepSimulatorMode(): [boolean, (next: boolean) => void] {
  const value = useSyncExternalStore(subscribe, getStepSimulatorMode, () => false);
  return [value, setStepSimulatorMode];
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readInitialValue(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}
