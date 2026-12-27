import type { LensRuntimeContract } from "@/runtime";
import { columnsFor, columnsState } from "./actionBoardColumns";

type Owner = LensRuntimeContract["actionItems"];

// The server is the authority for Ready and for project close policy. Never
// fall back to a plain status patch after a policy refusal or a transport error.
export async function closeIfGoverned(
  owner: Owner, itemId: string, destination: string,
  options: { expectedProjectId: string; expectedUpdatedAt: number; updateNote?: string; deferDiscussionCloseMs?: number },
  current: () => boolean,
) {
  const scope = options.expectedProjectId;
  const { columns } = destination === "done" || columnsState(scope) === "loaded" || !owner.listColumns
    ? columnsFor(scope) : await owner.listColumns(scope);
  if (!current()) throw new Error("The Board changed. Open the ticket again.");
  if (destination !== "done" && !columns.some(c => c.kind === "done" && c.id === destination)) return null;
  if (!owner.closeBoardItem) throw new Error("Close is not available in this window.");
  const before = (await owner.list()).items.find(item => item.id === itemId);
  if (!current() || !before || (before.egregoreProjectId || "") !== scope ||
      before.updatedAt !== options.expectedUpdatedAt)
    throw new Error("This ticket changed. Open the current ticket and try again.");
  const result = await owner.closeBoardItem({
    itemId,
    expectedProjectId: scope,
    expectedUpdatedAt: before.updatedAt,
    ...(options.updateNote ? { reason: options.updateNote } : {}),
    ...(options.deferDiscussionCloseMs !== undefined
      ? { deferDiscussionCloseMs: options.deferDiscussionCloseMs }
      : {}),
  });
  if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
  if (!current()) throw new Error("Ticket closed in the previous Board.");
  const saved = result.canonicalItem ?? (await owner.list()).items.find(item => item.id === itemId);
  if (!saved || saved.id !== itemId || saved.status !== "done" || (saved.egregoreProjectId || "") !== scope)
    throw new Error("The Board accepted Close but the ticket changed. Refresh the Board.");
  // The answer can leave out the number, which does not change.
  return saved.ref || !before.ref ? saved : { ...saved, ref: before.ref };
}
