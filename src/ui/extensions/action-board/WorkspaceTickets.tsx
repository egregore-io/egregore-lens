import { useWorkspaceSectionCount } from "@/plugin/workspaceSectionDoor";
import { countedActionItems, isDone } from "./actionBoardColumns";
import { statusLabel } from "./actionBoardModel";
import { usePersistentActionItems } from "./actionBoardStore";
import { useOpenTicket } from "./actionBoardTicketOpen";

export function WorkspaceTickets() {
  const [items] = usePersistentActionItems();
  const open = useOpenTicket({ items });
  const assigned = countedActionItems(items)
    .filter(
      (item) =>
        !isDone(item) && (item.owner === "human" || item.owner === "mixed"),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  useWorkspaceSectionCount(assigned.length);
  const mine = assigned.slice(0, 3);
  return mine.length ? (
    mine.map((item) => {
      const status = statusLabel(item.status, item);
      return (
        <button
          key={item.id}
          className="lens-ws-entry"
          title={`${item.ref ? item.ref + " · " : ""}${item.title}`}
          onClick={(event) => open(item.id, "rail", event.currentTarget)}
        >
          <b className="lens-ws-dot" data-status={item.status} aria-hidden />
          <span>{item.title}</span>
          <em>{status}</em>
        </button>
      );
    })
  ) : (
    <span className="lens-ws-empty">No open tickets assigned to you</span>
  );
}
