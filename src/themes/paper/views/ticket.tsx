import type { TicketOffer, TicketView } from "@/ui/extensions/action-board/TicketPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./ticket.css";

const { About, Belongings, Comments, Details, DoneWhen, Extensions, Filter, Heading, Mates, Notes, Parent, Picture, Standing, Subtasks, Tab, Unsaved, Updates } = partsOfLens<TicketOffer>();

/** A ticket is a ticket: its text, and a stub to tear off that says how it stands. On the left page lie the others of its stage and the slip of what happened. */
export default function Ticket({ title, place, stage, editing, criteria, comments, side, show, tabs, beside: withSides, sections }: TicketView) {
  const shown = side === null || side === "comments" ? "updates" : side;
  return <div className="pp-view pp-ticket">
    <aside className="pp-page" data-left="" aria-label="Beside it">
      <Mates />
      {withSides && <section className="pp-bill">
        <nav aria-label={sections}>
          {[{ id: "updates", label: "What happened" }, ...tabs, { id: "details", label: "Details" }].map(({ id, label }) =>
            <button key={id} type="button" aria-pressed={shown === id} onClick={() => show(id)}>{label}</button>)}
          <span />
          {shown === "updates" && <Filter />}
        </nav>
        {shown === "updates" ? <Updates /> : shown === "details" ? <Details /> : <Tab />}
      </section>}
    </aside>
    <div className="pp-page" data-right="">
      <article className="pp-pass" aria-label={title}>
        <div className="pp-pass-body ticket-what">
          <div className="pp-pass-place"><Parent /><small title={place}>{place}</small></div>
          <Heading /><Notes /><About />
          {(criteria || editing) && <DoneWhen />}
          <Unsaved /><Subtasks /><Extensions />
        </div>
        <div className="pp-stub">
          <Picture kind="stage" name={stage} />
          <Standing />
          <Belongings />
        </div>
      </article>
      {withSides && <section className="pp-stickers" aria-label="Comments"><h3>Comments{comments > 0 && <small>{comments}</small>}</h3><Comments /></section>}
    </div>
  </div>;
}
