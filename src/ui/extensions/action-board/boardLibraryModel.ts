import { countedActionItems, isDone, isDropped, isOpen, itemKind } from "./actionBoardColumns";
import { isBlocked } from "./actionBoardListModel";
import { statusLabel, type ActionItem } from "./actionBoardModel";

export const libraryLanes = {
  backlog: "Backlog", todo: "To do", active: "In progress", review: "In review",
};
export const libraryScopes = { open: "Open", blocked: "Blocked", done: "Done", all: "All" };
export type LibraryStage = keyof typeof libraryLanes | keyof typeof libraryScopes;

export function inLibraryStage(item: ActionItem, stage: LibraryStage): boolean {
  switch (stage) {
    case "all": return true;
    case "open": return isOpen(item);
    case "done": return isDone(item);
    case "blocked": return isOpen(item) && isBlocked(item);
    // Backlog and Todo share a kind. A custom not-started column belongs in To do.
    case "backlog": return itemKind(item) === "not_started" && item.status === "backlog";
    case "todo": return itemKind(item) === "not_started" && item.status !== "backlog";
    default: return itemKind(item) === stage;
  }
}

export function libraryCounts(items: ActionItem[], whole: ActionItem[]) {
  const counts = { open: 0, blocked: 0, done: 0, all: 0, backlog: 0, todo: 0, active: 0, review: 0 };
  for (const item of countedActionItems(items, whole)) {
    counts.all++;
    if (isDropped(item)) continue;
    if (isDone(item)) { counts.done++; continue; }
    counts.open++;
    if (isBlocked(item)) counts.blocked++;
    const kind = itemKind(item);
    if (kind === "active" || kind === "review") counts[kind]++;
    if (kind === "not_started") counts[item.status === "backlog" ? "backlog" : "todo"]++;
  }
  return counts;
}


export function libraryStageLabel(item: ActionItem) {
  return stageWords(statusLabel(item.status, item));
}

/** The standard stages in the words the board uses for them; a board's own names stay as they are. */
export function stageWords(name: string) {
  switch (name) {
    case "Todo": return libraryLanes.todo;
    case "In Progress": return libraryLanes.active;
    case "In Review": return libraryLanes.review;
    default: return name;
  }
}

const WAITS_FIRST = ["review", "waiting", "active", "not_started", "done", "dropped"];
/** For the phone, where one stage stands under the other: what waits for somebody, then what goes on, then what is to come. */
export function stageRank(status: string, scope: string): number {
  return WAITS_FIRST.indexOf(itemKind({ status, egregoreProjectId: scope }) ?? "not_started") * 2 + (status === "backlog" ? 1 : 0);
}
