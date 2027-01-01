import type { ButtonHTMLAttributes } from "react";
import { VIEW_PARTS } from "@/ui/theme-views/viewParts";
import { actionDisplayTitle, statusLabel, type ActionItem } from "./actionBoardModel";
import { StatusRing } from "./ActionBoardShared";
import { useCachedActionBoardItems } from "./actionBoardStore";

const { Few } = VIEW_PARTS;

/** The tickets that stand in the same stage of the same project, for a theme that lays them beside the open one. */
export function TicketMates({ item, open }: { item: ActionItem; open(item: ActionItem): ButtonHTMLAttributes<HTMLButtonElement> }) {
  const others = useCachedActionBoardItems().filter((one) => one.id !== item.id && one.status === item.status && one.egregoreProjectId === item.egregoreProjectId && !one.archivedAt);
  return <section className="ticket-mates" aria-label={`Also in ${statusLabel(item.status, item)}`}>
    <h3>{statusLabel(item.status, item)}</h3>
    <Few of={[item, ...others]} find={(one) => `${one.ref ?? ""} ${actionDisplayTitle(one)}`}>{(one) => <button key={one.id} type="button" title={actionDisplayTitle(one)} aria-current={one === item || undefined} {...(one === item ? {} : open(one))}>
      <span><StatusRing status={one.status} scope={one.egregoreProjectId} />{one.ref}</span><b>{actionDisplayTitle(one)}</b>
    </button>}</Few>
  </section>;
}
