import { CircleDot, Clock } from "lucide-react";
import { countedActionItems, isDone } from "./actionBoardColumns";
import { usePersistentActionItems } from "./actionBoardStore";
import { useOpenTicket } from "./actionBoardTicketOpen";

export function WorkspaceTickets() {
  const [items] = usePersistentActionItems();
  const open = useOpenTicket({ items });
  const mine = countedActionItems(items)
    .filter(
      (item) =>
        !isDone(item) && (item.owner === "human" || item.owner === "mixed"),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3);
  return mine.length ? (
    mine.map((item) => {
      const Icon = item.status === "todo" ? Clock : CircleDot;
      return (
        <button
          key={item.id}
          className="lens-ws-tab"
          title={item.title}
          onClick={(event) => open(item.id, "rail", event.currentTarget)}
        >
          <Icon />
          <span>{item.title}</span>
          <small>{item.ref}</small>
        </button>
      );
    })
  ) : (
    <span className="lens-ws-empty">No open tickets assigned to you</span>
  );
}
