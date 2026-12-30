import { Actions, Closing, Comments, CopyRef, Description, LatestUpdate, Mark, Owner, PeekBody, PeekFoot, PeekHead, Priority, Scene, StageLabel, Tools } from "lens";

export default function TicketPeek({ ticket, expanded }) {
  return <>
    <PeekHead>
      <div className="lens-peek-v2-header">
        <Scene />
        <div className="lens-peek-v2-bar"><Mark /> Ticket<CopyRef /><Tools /></div>
        <div className={expanded ? "lens-peek-title" : "lens-peek-title lens-peek-title-clamp"}>{ticket.title}</div>
        <div className="lens-peek-meta">
          <StageLabel />
          <Owner />
          <Priority />
          {ticket.project && <span>{ticket.project}</span>}
          {ticket.due && <span className="lens-peek-due">due {ticket.due}</span>}
        </div>
      </div>
    </PeekHead>
    <PeekBody>
      <Description />
      <LatestUpdate />
      <Closing />
      <Comments />
    </PeekBody>
    <PeekFoot>
      <Actions />
    </PeekFoot>
  </>;
}
