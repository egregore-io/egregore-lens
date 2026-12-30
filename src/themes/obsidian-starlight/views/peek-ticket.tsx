import type { TicketPeekOffer, TicketPeekView } from "@/ui/features/references/chips/peekCards";
import { partsOfLens } from "@/ui/theme-views/lens";
import { PeekOfPlace } from "./peek";

const { Actions, Closing, Comments, CopyRef, Description, LatestUpdate, Mark, Owner, Picture, Priority, StageLabel, Tools } = partsOfLens<TicketPeekOffer>();

/** A ticket stands in the place of its stage. */
export default function TicketPeek({ ticket }: TicketPeekView) {
  return <PeekOfPlace whole={ticket.title} picture={<Picture kind="stage" name={ticket.stage} />} mark={<><Mark /><CopyRef /></>} tools={<Tools />}
    title={<div className="lens-peek-title lens-peek-title-clamp">{ticket.title}</div>}
    facts={<div className="lens-peek-meta"><StageLabel /><Owner /><Priority />{ticket.project && <span>{ticket.project}</span>}{ticket.due && <span className="lens-peek-due">due {ticket.due}</span>}</div>}
    body={<><Description /><LatestUpdate /><Closing /><Comments /></>} foot={<Actions />} />;
}
