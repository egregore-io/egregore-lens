import { useId, useRef, useState, useSyncExternalStore } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import type { BoardStartConflict } from "@/runtime/types/projects";
import { Button } from "@/ui/design/primitives";
import { boardIntentCurrent, captureBoardIntent, dispatchBoardGesture, type BoardIntent } from "./actionBoardColumns";
import { needsMockup } from "./actionBoardListModel";
import type { ActionItem } from "./actionBoardModel";
import { readActionBoardItems, readActionBoardReadStatus, refreshActionBoardItems, subscribeActionBoardItems } from "./actionBoardStore";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { projectTodos } from "./todoOrder";

function TodoControls({ item, busy, move }: {
  item: ActionItem; busy: boolean; move(rows: ActionItem[], index: number, offset: -1 | 1): void;
}) {
  const rows = projectTodos(useSyncExternalStore(subscribeActionBoardItems, readActionBoardItems, readActionBoardItems),
    item.egregoreProjectId);
  const index = rows.findIndex(row => row.id === item.id);
  if (index < 0 || rows.length < 2) return null;
  return <span role="group" aria-label="To do order">
    <Button type="button" size="sm" variant="ghost" disabled={busy || index === 0}
      onClick={() => move(rows, index, -1)}>Earlier</Button>
    <Button type="button" size="sm" variant="ghost" disabled={busy || index === rows.length - 1}
      onClick={() => move(rows, index, 1)}>Later</Button>
  </span>;
}

function startBlocker(item: ActionItem) {
  if (item.assignee.type !== "profile" || !item.assignee.id.trim()) return "Assign an agent before starting.";
  if (!item.acceptance_criteria.trim()) return "Fill in “Turn over when” before starting.";
  if (needsMockup({ ...item, status: "todo" })) return "Mock-up needed. Link an approved version before starting.";
  return null;
}

type Switch = { conflict: BoardStartConflict; intent: BoardIntent };

export function TicketLifecycle({ item }: { item: ActionItem }) {
  const api = useLensRuntimeOptional()?.actionItems;
  const ownerDisplay = useTicketOwnerDisplay();
  const [confirmation, confirm] = useState<Switch>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const hint = useId();
  const pause = item.status === "in_progress";
  if (item.idea || !["todo", "paused", "in_progress"].includes(item.status)) return null;
  const lifecycle = pause ? api?.pauseBoardItem : api?.startBoardItem;
  // The backend treats an empty projectId as unrestricted. Never send it.
  const reorder = item.status === "todo" && item.egregoreProjectId.trim() ? api?.reorderTodo : undefined;
  if (!lifecycle && !reorder) return null;

  const itemId = item.id;
  const agentId = item.assignee.id;
  const agentName = ownerDisplay(item.egregoreProjectId, agentId).name || agentId;
  const scope = item.egregoreProjectId || "";
  const blocked = pause ? null : startBlocker(item);
  const intent = captureBoardIntent(scope, itemId);
  const pending = confirmation && boardIntentCurrent(confirmation.intent, scope) &&
    confirmation.conflict.agentId === agentId && !blocked && !pause ? confirmation : null;

  async function move(shown: ActionItem[], index: number, offset: -1 | 1) {
    if (!reorder || sending.current || !shown[index + offset]) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const ids = shown.map(row => row.id);
      ids.splice(index, 1);
      ids.splice(index + offset, 0, itemId);
      const result = await dispatchBoardGesture(intent, () => {
        const current = projectTodos(readActionBoardItems(), scope);
        if (readActionBoardReadStatus().state !== "current" || current.length !== shown.length ||
            current[index]?.updatedAt !== item.updatedAt || current.some((row, i) =>
              row.id !== shown[i]?.id || row.sortOrder !== shown[i]?.sortOrder || row.updatedAt !== shown[i]?.updatedAt)) {
          throw new Error("To do changed. Refresh before reordering.");
        }
        return reorder({ orderedItemIds: ids, projectId: scope });
      }, { shownScope: scope });
      if (!boardIntentCurrent(intent, scope)) return;
      if (!result.ok) throw new Error(result.message || "The board refused this order.");
      // The transaction can skip a ticket that left To do during the request.
      const partial = result.orderedItemIds.length !== ids.length || ids.some((id, i) => id !== result.orderedItemIds[i]);
      await refreshActionBoardItems();
      if (partial && boardIntentCurrent(intent, scope)) setError("To do changed. Check the refreshed order.");
    } catch (cause) {
      if (boardIntentCurrent(intent, scope)) setError(cause instanceof Error ? cause.message : "Board unavailable.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function run(request: BoardIntent, parkCurrentItemId?: string) {
    if (sending.current || blocked) return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    confirm(undefined);
    try {
      const result = await dispatchBoardGesture(request, () => {
        const rows = readActionBoardItems();
        const current = rows.find(row => row.id === itemId);
        if (readActionBoardReadStatus().state !== "current" || !current || current.idea ||
            current.status !== item.status || (current.egregoreProjectId || "") !== scope ||
            current.assignee.id !== agentId || current.assignee.type !== item.assignee.type ||
            current.updatedAt !== item.updatedAt || (!pause && startBlocker(current))) {
          throw new Error("This ticket changed. Refresh before trying again.");
        }
        if (rows.some(row => row.parent_id === itemId)) throw new Error("The subtasks determine this ticket’s status.");
        return pause ? api!.pauseBoardItem!({ itemId }) :
          api!.startBoardItem!({ itemId, agentId, ...(parkCurrentItemId ? { parkCurrentItemId } : {}) });
      }, { shownScope: scope });
      if (!boardIntentCurrent(request, scope)) return;
      if (result.ok) {
        await refreshActionBoardItems();
      } else if (!pause && !parkCurrentItemId && result.code === "ALREADY_IN_PROGRESS" &&
          result.conflict?.itemId && result.conflict.itemId !== itemId && result.conflict.agentId === agentId) {
        confirm({ conflict: result.conflict, intent: request });
      } else {
        setError(result.message || "The board refused this change.");
      }
    } catch (cause) {
      if (boardIntentCurrent(request, scope)) setError(cause instanceof Error ? cause.message : "Board unavailable.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <div className="ticket-lifecycle" aria-busy={busy}>
    {pending ? <>
      <span id={hint}>{agentName} is already in progress on {pending.conflict.ref} ({pending.conflict.title}).
        Pause {pending.conflict.ref} and start this item?</span>
      <Button type="button" size="sm" aria-describedby={hint}
        onClick={() => void run(pending.intent, pending.conflict.itemId)}>Pause and start</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => confirm(undefined)}>Cancel</Button>
    </> : <>
      {reorder && <TodoControls item={item} busy={busy} move={move}/>}
      {lifecycle && <Button type="button" size="sm" variant="outline" disabled={busy || !!blocked}
        aria-describedby={blocked ? hint : undefined} onClick={() => void run(intent)}>
        {pause ? "Pause" : item.status === "paused" ? "Resume" : "Start"}
      </Button>}
      {lifecycle && blocked && <small id={hint}>{blocked}</small>}
    </>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
