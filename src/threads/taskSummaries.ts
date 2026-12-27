import type { BoardThreadSource } from "../stores/actionColumns/threadLifecycle";
import { readBoardSummaries } from "./decisionSummaries";
import { subjectFilter } from "./subjects";
import { LensStoreError, type LensStoreTransport } from "./storage/transport";

type Board = { generation: BoardThreadSource["generation"]; actionItems: Pick<BoardThreadSource["actionItems"], "list"> };

export function taskSummaryCommands(store: Pick<LensStoreTransport, "read">, board: Board) {
  return {
    async listTaskSummaries(ids: readonly string[]) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200)
        throw new LensStoreError("invalid_params", "Expected 1 to 200 task IDs");
      const keys = [...new Set(ids.map(taskId => subjectFilter({ kind: "task", taskId })[1]))];
      const { groups, previews, current } = await readBoardSummaries(store, board, "task", keys);
      await previews([...groups.values()]);
      current();
      if (!groups.size) return { summaries: [] };

      // Recheck the Board after all Nexus reads. Deleted tickets are hidden,
      // while a moved ticket keeps all its threads under its stable ID.
      const { items } = await board.actionItems.list();
      current();
      const visible = new Set<string>();
      for (const { id } of items) {
        if (!groups.has(id)) continue;
        if (visible.has(id)) throw new LensStoreError("conflict", "Ambiguous discussion owner");
        visible.add(id);
      }
      const summaries = keys.filter(key => visible.has(key)).map(task_id => {
        const { count, state, only_thread, latest } = groups.get(task_id)!.summary;
        return { task_id, count, state, only_thread, latest };
      });
      return { summaries };
    },
  };
}
