import type { CSSProperties } from "react";
import { GitBranch } from "lucide-react";
import type { ChangesOffer, ChangesView, ShownChange, ShownStage } from "../../../../plugins/lens.activity/ui/ChangesPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./changes.css";

const { Face, Few, Keys, Makers, Notices, Opened, Ticket } = partsOfLens<ChangesOffer>();
/** What is stamped on a slip that has been through a stage. */
const STAMPS: Partial<Record<ShownStage["kind"], string>> = { review: "passed", tests: "tested", install: "in", done: "in" };

/** Every change is a routing slip with a field for each stage. A stage it has been through is stamped. */
export default function Changes({ headline, stages, ways }: ChangesView) {
  const slips = stages.flatMap(({ id, changes }) => changes.map((change) => ({ change, at: id })));
  // What waits for the person lies on top, then two of every stage, so that each of them is seen.
  const early = new Set(stages.flatMap(({ changes }) => changes.filter(({ waits }, n) => waits || n < 2)));
  const sorted = [...slips.filter(({ change }) => early.has(change)), ...slips.filter(({ change }) => !early.has(change))];
  const field = (change: ShownChange, at: string, { id, name, kind }: ShownStage, turn: number) =>
    id === at ? <small data-asks={change.stopped || change.waits ? "" : undefined}><b>{name}</b>{change.says || name}</small>
      : change.passed.includes(id) ? <i data-turn={turn % 3} title={name}>{STAMPS[kind] ?? "passed"}</i> : null;
  return <div className="pp-view pp-changes">
    <header><h1><span className="pp-sign" aria-hidden="true"><GitBranch /></span>{headline}</h1><div><Keys /></div></header>
    <Notices />
    <Makers />
    <section className="pp-routes" aria-label="On the way" style={{ "--pp-stages": stages.length } as CSSProperties}>
      <div aria-hidden="true"><span />{stages.map(({ id, name, changes }) => <b key={id}>{name}<small>{changes.length}</small></b>)}</div>
      {sorted.length ? <Few of={sorted} shown={Math.max(6, early.size)} find={({ change: { title, by, ticket } }) => `${title} ${by.name} ${ticket ?? ""}`}>
        {({ change, at }) => <article key={change.key}>
          <div><button type="button" onClick={change.open} title={change.title}>{change.title}</button>
            <p><span className="pp-maker"><Face of={change.by} /><span>{change.by.name === "?" ? "Not known" : change.by.name}</span></span>{change.ticket && <Ticket name={change.ticket} />}</p></div>
          {stages.map((stage, n) => <span key={stage.id}>{field(change, at, stage, n + change.title.length)}</span>)}
        </article>}
      </Few> : <p>Nothing is on the way now.</p>}
    </section>
    <nav aria-label="More changes">{ways.map(({ name, says, open, press }) => <button key={name} type="button" aria-expanded={open} onClick={press}><b>{name}</b><small>{says}</small></button>)}</nav>
    <Opened />
  </div>;
}
