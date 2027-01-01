import type { PanePickerRow, PanePickerSource } from "@lens/plugin";
import { countWaitingForYou, type ChangesStore, type ChangeSummary, type ProjectChangesSnapshot } from "./changesStore";

const SHOWN = 3;
/** What was read within this time is shown again without asking. A change in the meantime is told anyway. */
const FRESH_FOR = 60_000;

const waitsForYou = (change: ChangeSummary) => change.gate?.gateId === "review" && change.gate.turn === "You";

/** Under way: not merged long ago, not given up. What waits for the person comes first, then the latest. */
function goingOn({ branches, merges }: ProjectChangesSnapshot): readonly ChangeSummary[] {
  return [...branches, ...merges]
    .filter((change) => !change.historical && !change.notNeeded && !change.mergedAnotherWay && change.gate?.gateId !== "done")
    .map((change, index) => ({ change, index }))
    .sort((a, b) => Number(waitsForYou(b.change)) - Number(waitsForYou(a.change)) || a.index - b.index)
    .map(({ change }) => change);
}

function said(change: ChangeSummary): string {
  if (waitsForYou(change)) return "Waits for your review";
  if (change.gate?.stopped) return change.gate.reason || "Stopped";
  if (change.gate?.gateId === "review") return "Waits for a review";
  return change.gate?.gateName || (change.merged ? "Merged" : "In progress");
}

/** The window with the changes, open at one of them or at the list. */
const changesWindow = (projectId: string, changeKey = "") => ({ surfaceId: "changes", title: "Changes", params: { projectId, changeKey } });

/** The page "New pane": what goes on in the project of the pane. Without a project the window asks which one. */
export function createChangeRows(store: ChangesStore): PanePickerSource {
  return {
    read({ projectId }) {
      const snapshot = projectId ? store.getSnapshot(projectId) : null;
      if (!projectId || snapshot?.status !== "ready") return { rows: [] };
      return {
        count: countWaitingForYou(snapshot),
        all: "All changes",
        rows: goingOn(snapshot).slice(0, SHOWN).map((change): PanePickerRow => ({
          id: change.changeKey,
          label: change.title,
          note: said(change),
          open: () => changesWindow(projectId, change.changeKey),
        })),
      };
    },
    subscribe: ({ projectId }, listener) => (projectId ? store.subscribe(projectId, listener, FRESH_FOR) : () => {}),
    window: ({ projectId }) => changesWindow(projectId ?? ""),
  };
}
