import type { TicketPeekOffer, TicketPeekView } from "@/ui/features/references/chips/peekCards";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./peek.css";

const { Actions, Closing, Comments, CopyRef, Description, LatestUpdate, Mark, Owner, PeekBody, PeekFoot, PeekHead, Picture, Priority, StageLabel, Tools } = partsOfLens<TicketPeekOffer>();

/** The ticket itself, small: what it is about, and the stub with how it stands. */
export default function TicketPeek({ ticket }: TicketPeekView) {
  return <div className="pp-peek" data-paper="ticket">
    <div>
      <PeekHead><div className="pp-peek-bar"><span><Mark /><CopyRef /></span>{ticket.project && <small title={ticket.project}>{ticket.project}</small>}<Tools /></div><h2 title={ticket.title}>{ticket.title}</h2></PeekHead>
      <PeekBody><Description /><LatestUpdate /><Closing /><Comments /></PeekBody>
      <PeekFoot><Actions /></PeekFoot>
    </div>
    <aside><Picture kind="stage" name={ticket.stage} /><StageLabel /><Owner /><Priority />{ticket.due && <small>Due {ticket.due}</small>}</aside>
  </div>;
}
