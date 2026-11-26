// The rail door, recorded instead of opened (there is no workbench layout in
// the fixture): every other export is the real module's. Swapped in for
// "@/plugin/taskDiscussionSideOpen" by tests/browser/action-board-list.mjs.
export * from "../../../../src/plugin/taskDiscussionSideOpen";

declare global {
  interface Window { __rail?: { ref: string; replacing: string | null }[] }
}

export function useOpenTaskTabReplacing() {
  return (taskRef: string, replacing: string | null) => {
    (window.__rail ??= []).push({ ref: taskRef, replacing });
    // `?rail=1`: the fixture's right region draws the ticket (the real detail), as the workbench's rail tab would.
    window.dispatchEvent(new CustomEvent("fixture-rail", { detail: taskRef }));
    return `task:${taskRef}`;
  };
}
