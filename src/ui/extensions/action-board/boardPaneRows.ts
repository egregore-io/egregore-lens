import type { PanePickerFacts, PanePickerSource } from "@/ui/workbench/protocol/panePickerSource";
import { TASK_DISCUSSION_RESOLVER_ID, taskDiscussionRefs } from "@/ports/extensions/taskDiscussionTarget";
import { countsInMetrics, itemKind, onBoard } from "./actionBoardColumns";
import { actionDisplayTitle, statusLabel, type ActionItem } from "./actionBoardModel";
import { readActionBoardItems, subscribeActionBoardItems } from "./actionBoardStore";

const SHOWN = 3;
/** Under way. The others are not begun or over. */
const GOING_ON = new Set(["active", "waiting", "review"]);
const WAITS = new Set(["waiting", "review"]);

let of: readonly ActionItem[] | null = null;
let facts: PanePickerFacts = { rows: [] };

/** The page "New pane" shows which tasks moved last, and how many are in review or blocked. */
export const boardPaneRows: PanePickerSource = {
  read() {
    const items = readActionBoardItems();
    if (items === of) return facts;
    of = items;
    const going = items.filter((item) => onBoard(item) && !item.archivedAt && GOING_ON.has(itemKind(item)) && countsInMetrics(item));
    const latest = [...going].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, SHOWN);
    facts = {
      count: going.filter((item) => WAITS.has(itemKind(item))).length,
      all: "The whole board",
      rows: latest.map((item) => ({
        id: item.id,
        label: actionDisplayTitle(item),
        note: statusLabel(item.status, item),
        open() {
          const refs = taskDiscussionRefs({ taskRef: item.ref ?? undefined });
          return refs
            ? { surfaceId: "action-board-task", title: refs.taskRef, params: { taskRef: refs.taskRef }, chatBinding: { resolverId: TASK_DISCUSSION_RESOLVER_ID, target: refs } }
            : { surfaceId: "action-board" };
        },
      })),
    };
    return facts;
  },
  subscribe: (_place, listener) => subscribeActionBoardItems(listener),
};
