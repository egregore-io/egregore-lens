import { humanAgentName } from "@/lib/humanLabels";
import { useId, useRef, useState } from "react";
import { useVisibleExternalStore } from "@/ui/workbench/layout/surfaceVisibility";
import { useLensRuntimeOptional } from "@/runtime";
import type { BoardStartConflict } from "@/runtime/types/projects";
import { Button } from "@/ui/design/primitives";
import { boardIntentCurrent, captureBoardIntent, dispatchBoardGesture, type BoardIntent } from "./actionBoardColumns";
import { needsMockup } from "./actionBoardListModel";
import type { ActionItem } from "./actionBoardModel";
import { readActionBoardItems, readActionBoardReadStatus, refreshActionBoardItems, subscribeActionBoardItems } from "./actionBoardStore";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { projectTodos } from "./todoOrder";
import { said } from "@/lib/boardWord";

function startBlocker(item: ActionItem) {
  if (item.assignee.type !== "profile" || !item.assignee.id.trim()) return "Assign an agent before starting.";
  if (!item.acceptance_criteria.trim()) return "Fill in “Turn over when” before starting.";
  if (needsMockup({ ...item, status: "todo" })) return "Mock-up needed. Link an approved version before starting.";
  return null;
}

type Switch = { conflict: BoardStartConflict; intent: BoardIntent };

type Move = (rows: ActionItem[], index: number, offset: -1 | 1) => void;

/** Where a ticket can go among its project's To do. Null when it stands alone there. */
export function useTodoPlace(item: ActionItem, move: Move) {
  const rows = projectTodos(
    useVisibleExternalStore(subscribeActionBoardItems, readActionBoardItems, readActionBoardItems, { transition: true }),
    item.egregoreProjectId,
  );
  const index = rows.findIndex(row => row.id === item.id);
  if (index < 0 || rows.length < 2) return null;
  return {
    earlier: index > 0 ? () => move(rows, index, -1) : null,
    later: index < rows.length - 1 ? () => move(rows, index, 1) : null,
  };
}

function TodoControls({ item, busy, move }: { item: ActionItem; busy: boolean; move: Move }) {
  const place = useTodoPlace(item, move);
  return place && <span role="group" aria-label="To do order">
    <Button type="button" size="sm" variant="ghost" disabled={busy || !place.earlier}
      onClick={() => place.earlier?.()}>Earlier</Button>
    <Button type="button" size="sm" variant="ghost" disabled={busy || !place.later}
      onClick={() => place.later?.()}>Later</Button>
  </span>;
}

/**
 * Starting, pausing and ordering one ticket. Null where none of it applies. Mount it again for
 * another ticket only. A refusal is about the ticket as it was and goes when it changes; a question
 * stands as long as the ticket's status, owner and project do.
 */
export function useTicketLifecycle(item: ActionItem) {
  const api = useLensRuntimeOptional()?.actionItems;
  const ownerDisplay = useTicketOwnerDisplay();
  const [asked, ask] = useState<Switch & { standing: string }>();
  const [refusal, setRefusal] = useState<{ text: string; updatedAt: number }>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const pause = item.status === "in_progress";
  const standing = JSON.stringify([item.status, item.assignee.id, item.egregoreProjectId]);
  const confirmation = asked?.standing === standing ? asked : undefined;
  const confirm = (next?: Switch) => ask(next && { ...next, standing });
  // What the ticket is now, for an answer that comes after it has changed.
  const latest = useRef(item.updatedAt);
  latest.current = item.updatedAt;
  const error = refusal?.updatedAt === item.updatedAt ? refusal.text : undefined;
  const setError = (text?: string) => setRefusal(text === undefined ? undefined : { text, updatedAt: latest.current });
  if (item.idea || !["todo", "paused", "in_progress"].includes(item.status)) return null;
  const lifecycle = pause ? api?.pauseBoardItem : api?.startBoardItem;
  // The backend treats an empty projectId as unrestricted. Never send it.
  const reorder = item.status === "todo" && item.egregoreProjectId.trim() ? api?.reorderTodo : undefined;
  if (!lifecycle && !reorder) return null;

  const itemId = item.id;
  const agentId = item.assignee.id;
  const agentName = humanAgentName(ownerDisplay(item.egregoreProjectId, agentId).name, agentId);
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
          throw new Error(said(item.egregoreProjectId, "This ticket changed. Refresh before trying again."));
        }
        if (rows.some(row => row.parent_id === itemId)) throw new Error(said(item.egregoreProjectId, "The subtasks determine this ticket’s status."));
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

  return {
    busy, error, agentName, blocked, move: reorder ? move : null,
    word: pause ? "Pause" : item.status === "paused" ? "Resume" : "Start",
    run: lifecycle ? () => void run(intent) : null,
    /** The agent has other work in hand: which, and both answers. */
    other: pending ? {
      ref: pending.conflict.ref, title: pending.conflict.title,
      switchTo: () => void run(pending.intent, pending.conflict.itemId),
      leave: () => confirm(undefined),
    } : null,
  };
}

export function TicketLifecycle({ item }: { item: ActionItem }) {
  const hint = useId();
  const lifecycle = useTicketLifecycle(item);
  if (!lifecycle) return null;
  const { busy, error, agentName, blocked, move, word, run, other } = lifecycle;
  return <div className="ticket-lifecycle" aria-busy={busy}>
    {other ? <>
      <span id={hint}>{agentName} is already in progress on {other.ref} ({other.title}).
        Pause {other.ref} and start this item?</span>
      <Button type="button" size="sm" aria-describedby={hint} onClick={other.switchTo}>Pause and start</Button>
      <Button type="button" size="sm" variant="ghost" onClick={other.leave}>Cancel</Button>
    </> : <>
      {move && <TodoControls item={item} busy={busy} move={move}/>}
      {run && <Button type="button" size="sm" variant="outline" disabled={busy || !!blocked}
        aria-describedby={blocked ? hint : undefined} onClick={run}>{word}</Button>}
      {run && blocked && <small id={hint}>{blocked}</small>}
    </>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
