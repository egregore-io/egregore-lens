import type { TicketOffer, TicketView } from "@/ui/extensions/action-board/TicketPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./ticket.css";

const { About, Belongings, Comments, Details, DoneWhen, Extensions, Filter, Heading, Notes, Parent, Picture, Standing, Subtasks, Tab, Unsaved, Updates } = partsOfLens<TicketOffer>();

/** The place of its stage is the head of a ticket, with its name on it. Below stand the work and the talk about it, beside them what happened. */
export default function Ticket({ title, place, stage, editing, criteria, comments, side, show, tabs, beside: withSides, sections }: TicketView) {
  const shown = side === null || side === "comments" ? "updates" : side;
  return <div className="sl-view sl-ticket">
    <article className="sl-ticket-main" aria-label={title}>
      <header data-long={title.length > 48 ? "" : undefined}>
        <Picture kind="stage" name={stage} />
        <div><Parent /><small title={place}>{place}</small><Heading /></div>
      </header>
      <div className="ticket-what">
        <Standing /><Notes /><About />
        {editing && <DoneWhen />}
        <Unsaved /><Subtasks /><Extensions />
      </div>
      {withSides && <section className="sl-ticket-talk">
        <h3>Comments{comments > 0 && <small>{comments}</small>}</h3>
        <Comments />
      </section>}
    </article>
    <aside aria-label={withSides ? "What happened" : "How it stands"}>
      {withSides && <section className="sl-ticket-plate sl-ticket-happened">
        <nav aria-label={sections}>
          {[{ id: "updates", label: "What happened" }, ...tabs, { id: "details", label: "Details" }].map(({ id, label }) =>
            <button key={id} type="button" aria-pressed={shown === id} onClick={() => show(id)}>{label}</button>)}
          <span />
          {shown === "updates" && <Filter />}
        </nav>
        {shown === "updates" ? <Updates /> : shown === "details" ? <Details /> : <Tab />}
      </section>}
      {criteria && !editing && <div className="sl-ticket-plate sl-ticket-done"><DoneWhen /></div>}
      <div className="sl-ticket-plate sl-ticket-belongs"><Belongings /></div>
    </aside>
  </div>;
}
