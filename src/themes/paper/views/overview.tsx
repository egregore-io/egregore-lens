import type { OverviewOffer, OverviewView } from "@/ui/extensions/projects-dashboard/overview-dial/OverviewPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./overview.css";

const { Agents, Changes, Face, Headline, Keys, Needs, Pages, Picture, Room, Threads, Tickets } = partsOfLens<OverviewOffer>();
/** So many stubs hang on the ticket roll of a project. */
const STUBS = 14;

/** A project is one long sheet, folded: its photograph is the first part, and each fold holds one thing. */
export default function Overview({ cover, leader, done, total, stages, board, away, opened }: OverviewView) {
  const off = total && done !== null ? Math.round(done / total * STUBS) : 0, known = total !== null && done !== null;
  return <div className="pp-view pp-overview" data-opened={opened ? "" : undefined}>
    {/* An opened part lies over the whole sheet: what is under it takes no focus. */}
    <section className="pp-face" {...(opened ? { inert: "" } : {})}>
      <Picture kind="project" index={cover} />
      <div>
        <Headline />
        {leader && <span className="pp-leader" title={leader}><Face of={leader} /><span>{leader}</span></span>}
        <p>{known ? `${done} of ${total} are done` : "How far it is, is not known yet"}</p>
        {known && total > 0 && <div className="pp-stubs" role="img" aria-label={`${done} of ${total} done`}>{Array.from({ length: STUBS }, (_, at) => <i key={at} data-off={at < off ? "" : undefined} />)}</div>}
        {stages.length > 0 && <div className="pp-stages">{stages.map((stage) => (stage.name !== "blocked" || stage.count > 0) &&
          <button key={stage.name} type="button" disabled={!board} onClick={board}><b>{stage.count}</b> {stage.label}</button>)}</div>}
        <Keys />
        {away && <button type="button" className="lens-view-more" onClick={away.back}>{away.words}</button>}
      </div>
    </section>
    <Room><Needs /><Tickets /><Agents /><Changes /><Pages /><Threads /></Room>
  </div>;
}
