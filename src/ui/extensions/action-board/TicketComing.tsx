import { Skeleton } from "@/ui/design/primitives";
import { useFrameHolds } from "@/ui/workbench/frame/surfaceHeader";
import { StatusRing } from "./ActionBoardShared";
import { TaskOwnerMark } from "./ActionBoardTaskOpen";
import { formatActorDisplay, statusLabel, actionDisplayTitle, type ActionItem } from "./actionBoardModel";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import "./ticketHalves.css";
import "./ticketComing.css";

const ROWS = [["42%", "88%", "64%"], ["34%", "76%"], ["48%", "92%", "80%", "38%"]];

/** Rows of the right side while they are read: as wide and as high as the real ones, and still. It is only seen
 * when the reading takes a moment (ticketComing.css), so a ticket that is there at once does not flash. */
export function TicketRowsComing({ label }: { label: string }) {
  return <div className="ticket-happened ticket-coming" role="status" aria-label={label} aria-busy="true">
    {ROWS.map((lines, index) => <article key={index}>
      <Skeleton width="1.25rem" height="1.25rem" radius="full" />
      <div>{lines.map((width, at) => <Skeleton key={at} width={width} height="0.7em" />)}</div>
    </article>)}
  </div>;
}

/** A ticket whose text is still being read. What the board knows of it stands where it will stay. */
export function TicketComing({ item, alias }: { item: ActionItem | null; alias?: string }) {
  const display = useTicketOwnerDisplay();
  useFrameHolds("ticket");
  const owner = item?.assignee.id;
  return <div className="ticket-halves" data-lens-opening-pending="">
    <div className="ticket-halves-in">
      <article className="ticket-what" aria-label={item ? actionDisplayTitle(item) : alias}>
        <h2>{item ? actionDisplayTitle(item) : alias}</h2>
        {item ? <div className="ticket-standing">
          <span className="ticket-standing-word" data-strong=""><StatusRing status={item.status} scope={item.egregoreProjectId} />{statusLabel(item.status, item)}</span>
          {owner ? <span className="ticket-standing-word"><TaskOwnerMark id={owner} />
            {formatActorDisplay(owner, (known) => display(item.egregoreProjectId, known)).name}</span> : null}
        </div> : null}
        <div className="ticket-coming ticket-text-coming">
          {["96%", "90%", "98%", "62%", "", "94%", "88%", "44%"].map((width, index) => width
            ? <Skeleton key={index} width={width} height="0.7em" /> : <br key={index} />)}
        </div>
      </article>
      <section className="ticket-story-side"><nav aria-hidden="true" /><TicketRowsComing label={`Loading ${item?.ref ?? alias ?? "it"}`} /></section>
    </div>
  </div>;
}
