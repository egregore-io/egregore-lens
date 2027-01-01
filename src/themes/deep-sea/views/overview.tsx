import type { OverviewOffer, OverviewView } from "@/ui/extensions/projects-dashboard/overview-dial/OverviewPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Cover } from "../covers";
import "./views.css";
import "./overview.css";

const { Agents, Changes, Face, Headline, Keys, Needs, Pages, Room, Threads, Tickets } = partsOfLens<OverviewOffer>();
/** So many parts has the measure of a project. */
const PARTS = 14;

/** Everything of a project is tied to one body: its sculpture, with a seal below it that says how far it is. */
export default function Overview({ cover, leader, done, total, stages, board, away, opened }: OverviewView) {
  const known = total !== null && done !== null, on = known && total ? Math.round(done / total * PARTS) : 0;
  return <div className="ds-view ds-overview" data-opened={opened ? "" : undefined}>
    <Room>
      <Needs /><Tickets /><Agents />
      {/* An opened part lies over all of it: what is under it takes no focus. */}
      <section className="ds-heart" aria-label="How far it is" {...(opened ? { inert: "" } : {})}>
        <Cover of={cover} />
        <div className="ds-lay ds-seal" data-near="">
          <Headline />
          {leader && <span className="ds-chip" title={leader}><Face of={leader} /><span>{leader}</span></span>}
          {known && total > 0 && <div className="ds-measure" role="img" aria-label={`${done} of ${total} done`}>{Array.from({ length: PARTS }, (_, at) => <i key={at} data-on={at < on ? "" : undefined} />)}</div>}
          <p>{known ? `${done} of ${total} are done` : "How far it is, is not known yet"}</p>
          {stages.length > 0 && <div className="ds-stages">{stages.map((stage) => (stage.name !== "blocked" || stage.count > 0) &&
            <button key={stage.name} type="button" disabled={!board} onClick={board}><b>{stage.count}</b> {stage.label}</button>)}</div>}
          <Keys />
          {away && <button type="button" className="lens-view-more" onClick={away.back}>{away.words}</button>}
        </div>
      </section>
      <Changes /><Pages /><Threads />
    </Room>
  </div>;
}
