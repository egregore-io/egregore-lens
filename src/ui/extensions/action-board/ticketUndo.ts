import { toast, type useRuntimeCommentsPort } from "@/ui/extensions/host";
import { isBoardVisitCurrent, refreshActionBoardItems, type BoardVisit } from "./actionBoardStore";

const NOTICE_MS = 10_000;

/** How many comments a ticket has, or null when that cannot be read in one go. */
export async function countComments(port: ReturnType<typeof useRuntimeCommentsPort>, taskId: string): Promise<number | null> {
  if (!port) return null;
  try {
    const page = await port.listThreads({ kind: "task", taskId }, { threadLimit: 50, entryLimit: 1 });
    return page.olderThreads === null ? page.threads.reduce((total, { thread }) => total + thread.entryCount, 0) : null;
  } catch {
    return null;
  }
}

function refusal(name: string, error: unknown): { message: string; again: boolean } {
  const { code, parentRef } = error as { code?: unknown; parentRef?: unknown };
  if (code === "DELETED_AGAIN") return { message: `${name} was deleted again in the meantime.`, again: false };
  if (code === "NOT_FOUND") return { message: `${name} is not there any more.`, again: false };
  if (code !== "CHANGED") return { message: `${name} could not be brought back.`, again: true };
  // Nothing of its own changed: it can come back once its story is there.
  if (typeof parentRef === "string") {
    return { message: `${name} belongs to ${parentRef}, which was deleted too. Bring ${parentRef} back first.`, again: true };
  }
  return { message: `${name} was changed in the meantime and could not be brought back.`, again: false };
}

const list = new Intl.ListFormat("en", { type: "conjunction" });

/** The links that could not come back with a ticket, in words; null when all did. */
function lostLinks(answer: unknown): string | null {
  const links = answer && typeof answer === "object" && "skippedLinks" in answer && Array.isArray(answer.skippedLinks)
    ? answer.skippedLinks.filter((ref): ref is string => typeof ref === "string" && ref !== "") : [];
  if (!links.length) return null;
  return `Its link${links.length === 1 ? "" : "s"} to ${list.format(links)} could not be restored.`;
}

/** Say that a ticket was deleted, and bring it back where it was if asked. */
export function offerTicketUndo({ ref, deleted, visit, reopen }: {
  ref: string | null;
  deleted: { id: string; deletion: string };
  visit: BoardVisit;
  /** Show it again. It was open when it was deleted. */
  reopen: () => void;
}): void {
  const name = ref ?? "The ticket";
  async function undo() {
    let answer: unknown;
    try {
      if (!isBoardVisitCurrent(visit) || !visit.door.undoDelete) throw new Error("The board is not there any more");
      answer = await visit.door.undoDelete(deleted);
    } catch (error) {
      const { message, again } = refusal(name, error);
      const retry = again && isBoardVisitCurrent(visit);
      toast({ kind: "error", message, durationMs: NOTICE_MS, ...(retry ? { actionLabel: "Try again", onAction: () => void undo() } : {}) });
      return;
    }
    // It is back even if the board cannot be read now: the next read shows it.
    await refreshActionBoardItems().catch(() => undefined);
    if (isBoardVisitCurrent(visit)) reopen();
    const lost = lostLinks(answer);
    if (lost) toast({ message: `${name} is back. ${lost}`, durationMs: NOTICE_MS });
  }
  // Taking the action removes the notice, so it cannot be asked for twice.
  toast({ message: `${name} deleted`, actionLabel: "Undo", onAction: () => void undo(), durationMs: NOTICE_MS });
}
