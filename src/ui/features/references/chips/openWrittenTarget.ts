import { canOpenChanges, openChangeAnywhere } from "@/plugin/changeOpenDoor";
import { parseChangeUri } from "@/ui/features/projects/changeUri";
import { parseCommitUri } from "@/ui/features/projects/commitUri";
import { openReferenceOverlay } from "./referenceOverlay";
import { openFileInApp } from "./referenceSource";

const FILE = /^(?:\/|[A-Za-z]:[\\/])/;

/** Whether `openWrittenTarget` has something to open for it. Without, no button is offered. */
export const opensWrittenTarget = (target: string): boolean => parseCommitUri(target) !== null || (parseChangeUri(target) !== null && canOpenChanges()) || FILE.test(target);

/** Opens what a page names in writing: an absolute file path, a Lens commit link, or a Lens change link. False for anything else. */
export function openWrittenTarget(target: string, from?: Element | null): boolean {
  const change = parseChangeUri(target);
  if (change) return openChangeAnywhere(change);
  const commit = parseCommitUri(target);
  if (commit) return openReferenceOverlay({ kind: "commit", target: commit, projectId: commit.projectId ?? null, ...(from ? { from } : {}) });
  if (!FILE.test(target)) return false;
  openFileInApp(target);
  return true;
}
