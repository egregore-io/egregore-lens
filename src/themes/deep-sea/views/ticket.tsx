import type { TicketOffer, TicketView } from "@/ui/extensions/action-board/TicketPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./ticket.css";

const { About, Belongings, Comments, Details, DoneWhen, Extensions, Filter, Heading, Notes, Parent, Standing, Subtasks, Tab, Unsaved, Updates } = partsOfLens<TicketOffer>();

/** What happened sinks along a line at the left, the ticket is read in the middle, and at the right how it stands lies on plates in front of the shell. */
export default function Ticket({ title, place, editing, criteria, comments, side, show, tabs, beside: withSides, sections }: TicketView) {
  const shown = side === null || side === "comments" ? "updates" : side;
  return <div className="ds-view ds-ticket" data-alone={withSides ? undefined : ""}>
    <Sculpture className="ds-ticket-shell" form="nautilus" at={6} zoom={1.25} x={.6} turn={[.2, .1, .9]} moves="never" />
    {withSides && <aside className="ds-sink" aria-label="Beside it">
      <nav aria-label={sections}>
        {[{ id: "updates", label: "What happened" }, ...tabs, { id: "details", label: "Details" }].map(({ id, label }) =>
          <button key={id} type="button" aria-pressed={shown === id} onClick={() => show(id)}>{label}</button>)}
        <span />
        {shown === "updates" && <Filter />}
      </nav>
      {shown === "updates" ? <Updates /> : shown === "details" ? <Details /> : <Tab />}
    </aside>}
    <article className="ds-read ticket-what" aria-label={title}>
      <div className="ds-read-place"><Parent /><small title={place}>{place}</small></div>
      <Heading /><Notes /><About />
      {(criteria || editing) && <DoneWhen />}
      <Unsaved /><Subtasks /><Extensions />
      {withSides && <section className="ds-said" aria-label="Comments"><h3>Comments{comments > 0 && <small>{comments}</small>}</h3><Comments /></section>}
    </article>
    <aside className="ds-facts" aria-label="How it stands">
      <div className="ds-lay" data-near=""><Standing /></div>
      <div className="ds-lay"><Belongings /></div>
    </aside>
  </div>;
}
