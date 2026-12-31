import type { OverviewOffer, OverviewView } from "@/ui/extensions/projects-dashboard/overview-dial/OverviewPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./overview.css";

const { Agents, Changes, Face, Headline, Keys, Needs, Pages, Picture, Room, Threads, Tickets } = partsOfLens<OverviewOffer>();

const Arc = ({ r, share }: { r: number; share: number }) => <>
  <circle cx="100" cy="100" r={r} />
  {share > 0 && <circle cx="100" cy="100" r={r} pathLength="100" strokeDasharray={`${share * 100} 100`} data-on="" />}
</>;

/** The project's own place in front, how far it is beside it, its stages as places, and below them a plate for each part. */
export default function Overview({ cover, leader, done, total, onTheWay, stages, board, away, opened, open }: OverviewView) {
  const of = (count: number | null) => total && count !== null ? count / total : 0;
  return <div className="sl-view sl-overview" data-opened={opened ? "" : undefined}>
    {/* An opened plate lies over the whole page: what is under it takes no focus. */}
    <div className="sl-overview-top" {...(opened ? { inert: "" } : {})}>
      <section className="sl-vista">
        <Picture kind="project" index={cover} />
        <div className="sl-vista-words">
          <Headline />
          {leader && <span className="sl-overview-leader" title={leader}><Face of={leader} /><span>{leader}</span></span>}
          <Keys />
          {away && <button type="button" className="sl-overview-away" onClick={away.back}>{away.words}</button>}
        </div>
      </section>
      <button type="button" className="sl-overview-ring" onClick={() => open("tickets")} aria-label={total === null ? "How far the project is" : `${done} of ${total} tickets done, ${onTheWay} on the way`}>
        <b>On the way{total !== null && <small>{done} of {total} done</small>}</b>
        <span>
          <svg viewBox="0 0 200 200" aria-hidden="true"><Arc r={92} share={of(done)} /><g><Arc r={75} share={of(onTheWay)} /></g></svg>
          <strong>{total === null ? "—" : <>{Math.round(of(done) * 100)}<sup>%</sup></>}</strong>
        </span>
        <span><i />Done<em>{done ?? "—"}</em></span>
        <span><i />On the way<em>{onTheWay}</em></span>
      </button>
      {stages.length > 0 && <div className="sl-overview-stages">
        {stages.map(({ name, label, count }) => (name !== "blocked" || count > 0) && <button key={name} type="button" disabled={!board} onClick={board}>
          <Picture kind="stage" name={name} /><span>{label}</span><b>{count}</b>
        </button>)}
      </div>}
    </div>
    <Room><Needs /><Changes /><Tickets /><Agents /><Pages /><Threads /></Room>
  </div>;
}
