import type { TicketPeekOffer, TicketPeekView } from "@/ui/features/references/chips/peekCards";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import { CRESTS } from "./peek";
import "./views.css";
import "./peek.css";

const { Actions, Closing, Comments, CopyRef, Description, LatestUpdate, Mark, Owner, PeekBody, PeekFoot, PeekHead, Priority, StageLabel, Tools } = partsOfLens<TicketPeekOffer>();

/** What a ticket is about and how it stands on the near plate, what one can do on the one below. */
export default function TicketPeek({ ticket }: TicketPeekView) {
  return <div className="ds-peek" data-carries="ticket">
    <Sculpture className="ds-peek-crest" {...CRESTS.ticket} />
    <div className="ds-peek-near">
      <PeekHead>
        <div className="ds-peek-bar"><span><Mark /><CopyRef /></span>{ticket.project && <small title={ticket.project}>{ticket.project}</small>}<Tools /></div>
        <h2 title={ticket.title}>{ticket.title}</h2>
        <div className="ds-peek-stands"><StageLabel /><Owner /><Priority />{ticket.due && <small>Due {ticket.due}</small>}</div>
      </PeekHead>
      <PeekBody><Description /><LatestUpdate /><Closing /><Comments /></PeekBody>
    </div>
    <div className="ds-peek-low"><PeekFoot><Actions /></PeekFoot></div>
  </div>;
}
