// Discussions on something that a plugin shows. All that is needed is in what was stored, so nobody is asked:
// they are read and answered also while the plugin is off.
import { describeElement } from "./commentMessage";
import { LensStoreError } from "./storage/transport";
import { elementOfKey } from "./subjects";

/** Where the store keeps the discussions of one element together. */
export const elementSubject = (key: string) => "element:" + key;

export function elementOwner(generation: () => number | null, key: string) {
  const visit = generation();
  let projectId: string;
  try {
    ({ projectId } = elementOfKey(key));
  } catch {
    throw new LensStoreError("not_found", "Discussion not found");
  }
  return {
    subject: elementSubject(key), kind: "element" as const, key, projectId, subjectRef: null, closedReason: null, describe: describeElement,
    async assertCurrent() {
      if (visit === null || generation() !== visit) throw new LensStoreError("conflict", "Lens source changed");
    },
  };
}
