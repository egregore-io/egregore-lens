import type { ModeDef } from "../layout";
import { generalistMode } from "./generalist";

const modeRegistry = new Map<string, ModeDef>();

export function registerMode(mode: ModeDef): void {
  modeRegistry.set(mode.id, mode);
}

export function getMode(id: string): ModeDef | undefined {
  return modeRegistry.get(id);
}

export function listModes(): ModeDef[] {
  return Array.from(modeRegistry.values());
}

// Built-ins.
registerMode(generalistMode);
