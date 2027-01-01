import type { ChangesOffer, ChangesView, ShownStage } from "../../../../plugins/lens.activity/ui/ChangesPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./changes.css";

const { Face, Few, Keys, Makers, Notices, Opened, Picture, Ticket } = partsOfLens<ChangesOffer>();
/** The place that a stage has on the board too. */
const SKY: Record<ShownStage["kind"], string> = { review: "in_review", tests: "in_progress", custom: "todo", install: "todo", done: "done" };

/** Every stage is a place under the same sky, with its changes on plates below it. */
export default function Changes({ headline, stages, ways }: ChangesView) {
  return <div className="sl-view sl-changes">
    <header><h1>{headline}</h1><div><Keys /></div></header>
    <Notices />
    <Makers />
    <div className="sl-changes-stages">
      {stages.map(({ id, name, kind, changes }) => <section key={id} aria-label={name}>
        <h2><Picture kind="stage" name={SKY[kind]} /><span>{name}</span><b>{changes.length}</b></h2>
        {changes.length ? <Few of={changes} shown={Math.max(3, changes.filter(({ waits }) => waits).length)} find={({ title, by, ticket }) => `${title} ${by.name} ${ticket ?? ""}`}>
          {({ key, title, by, ticket, says, stopped, waits, open }) => <article key={key}>
            <button type="button" onClick={open} title={title}>{title}</button>
            <p><Face of={by} /><span>{by.name === "?" ? "Not known" : by.name}</span>{ticket && <Ticket name={ticket} />}</p>
            {says && <small data-asks={stopped || waits ? "" : undefined}>{says}</small>}
          </article>}
        </Few> : <p className="sl-changes-calm">Nothing is here now.</p>}
      </section>)}
    </div>
    <nav aria-label="More changes">{ways.map(({ name, says, open, press }) => <button key={name} type="button" aria-expanded={open} onClick={press}><b>{name}</b><small>{says}</small></button>)}</nav>
    <Opened />
  </div>;
}
