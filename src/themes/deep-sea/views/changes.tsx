import type { ChangesOffer, ChangesView } from "../../../../plugins/lens.activity/ui/ChangesPlace";
import { LineFigure, type LineSheet } from "@/ui/design/primitives";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./changes.css";

const { Face, Few, Keys, Makers, Notices, Opened, Ticket } = partsOfLens<ChangesOffer>();

/** Five lines of one current. It swells and grows thin as it goes. */
function current({ ctx, width, height, time, ink }: LineSheet) {
  const middle = height / 2, high = middle - 4;
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1;
  for (let line = 0; line < 5; line++) {
    ctx.globalAlpha = .62 - line * .09;
    ctx.beginPath();
    for (let x = 0; x <= width + 6; x += 6) {
      const y = middle + high * (1 - line * .16) * (.55 + .45 * Math.sin(x * .007 - time * .35)) * Math.sin(x * .026 - time * .7 + line * .35);
      if (x) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** The changes drift in a current, from the first stage to the last. */
export default function Changes({ headline, stages, ways }: ChangesView) {
  return <div className="ds-view ds-changes">
    <header><h1>{headline}</h1><div><Keys /></div></header>
    <Notices />
    <Makers />
    <div className="ds-current">
      <LineFigure draw={current} />
      {stages.map(({ id, name, changes }) => <section key={id} aria-label={name}>
        <h2>{name}<small>{changes.length}</small></h2>
        {changes.length ? <Few of={changes} shown={Math.max(3, changes.filter(({ waits }) => waits).length)} find={({ title, by, ticket }) => `${title} ${by.name} ${ticket ?? ""}`}>
          {({ key, title, by, ticket, says, stopped, waits, open }) => <article key={key} className="ds-lay">
            <button type="button" onClick={open} title={title}>{title}</button>
            <p><span className="ds-chip"><Face of={by} /><span>{by.name === "?" ? "Not known" : by.name}</span></span>{ticket && <Ticket name={ticket} />}</p>
            {says && <small data-asks={stopped || waits ? "" : undefined}>{says}</small>}
          </article>}
        </Few> : <p className="ds-calm">Nothing is here now.</p>}
      </section>)}
    </div>
    <nav aria-label="More changes">{ways.map(({ name, says, open, press }) => <button key={name} type="button" aria-expanded={open} onClick={press}><b>{name}</b><small>{says}</small></button>)}</nav>
    <Opened />
  </div>;
}
