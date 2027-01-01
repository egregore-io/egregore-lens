import { useWorkspaceSectionCount } from "@/ui/extensions/host";
import { PhoneCut, PhoneRow } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { StatusRingGlyph } from "@/ui/design/primitives";
import { countedActionItems, isDone } from "./actionBoardColumns";
import { statusLabel } from "./actionBoardModel";
import type { ActionItem } from "./actionBoardModel";
import { useAssignedActionItems, usePersistentActionItems } from "./actionBoardStore";
import { useOpenTicket } from "./actionBoardTicketOpen";

export function WorkspaceTickets() {
  return document.documentElement.hasAttribute("data-lens-mobile") ? <PhoneTickets /> : <BoardTickets />;
}

function BoardTickets() {
  const [items, , pending] = usePersistentActionItems();
  return <AssignedTickets items={items} pending={pending} />;
}

function PhoneTickets() {
  return <AssignedTickets {...useAssignedActionItems()} />;
}

function AssignedTickets({ items, pending }: { items: ActionItem[]; pending: boolean }) {
  const open = useOpenTicket({ items });
  const assigned = countedActionItems(items)
    .filter(
      (item) =>
        !isDone(item) && (item.owner === "human" || item.owner === "mixed"),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
  useWorkspaceSectionCount(pending && !items.length ? null : assigned.length);
  const phone = usePhoneLayout();
  if (phone && assigned.length)
    return (
      <PhoneCut items={assigned}>{(item) => (
        <PhoneRow key={item.id} className="phone-workspace-row" lead={<StatusRingGlyph stage={item.blocked ? "blocked" : item.status} />} title={item.title}
          onPress={(event) => open(item.id, "rail", event.currentTarget)} />
      )}</PhoneCut>
    );
  if (phone) return <p className="lens-phone-none">{pending ? "They are being read." : "None given to you."}</p>;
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
  ) : pending && !items.length ? (
    <span className="lens-ws-empty">Loading tickets…</span>
  ) : (
    <span className="lens-ws-empty">No open tickets assigned to you</span>
  );
}
