/**
 * Zero-cycle door to open a Change Management change tab from anywhere in Lens
 * (references, Needs you, markdown links). Change Management registers its opener
 * when active; when the plugin is off, callers see false and stay safe.
 */
import type { ChangeLinkTarget } from "@/ui/features/projects/changeUri";

export type ChangeOpener = (target: ChangeLinkTarget) => boolean;

let current: ChangeOpener | null = null;

export function registerChangeOpener(open: ChangeOpener): () => void {
  current = open;
  return () => {
    if (current === open) current = null;
  };
}

export function openChangeAnywhere(target: ChangeLinkTarget): boolean {
  return current ? current(target) : false;
}

/** Whether there is a page to open a change on. */
export const canOpenChanges = (): boolean => current !== null;
