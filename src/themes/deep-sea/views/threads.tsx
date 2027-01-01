import type { ThreadsOffer, ThreadsView } from "@/ui/extensions/projects-dashboard/ThreadsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./threads.css";

const { Authors, Face, Few, Find, More, Narrow, New, Nothing, Problems, Reading, Sources, Status } = partsOfLens<ThreadsOffer>();

/** The threads hang from a jellyfish, one below the other. The chosen one is read on the strand beside them. */
export default function Threads({ count, threads, open, reading }: ThreadsView) {
  // The one that is read hangs among the first ones.
  const at = threads.findIndex(({ key }) => key === reading?.key), beads = at > 2 ? [threads[at]!, ...threads.filter((_, other) => other !== at)] : threads;
  return <section className="ds-view ds-threads" data-reading={reading ? "" : undefined} aria-label="Comment threads">
    <header><h1>Threads</h1><Status /><small>{count}</small><span /><Find /><Narrow /><New /></header>
    <div className="ds-threads-sources"><Sources /><Authors /></div>
    <div className="ds-hangs">
      <div className="ds-strand">
        <Sculpture className="ds-bell" form="jellyfish" at={19} zoom={1.3} y={-.04} />
        <Problems /><Nothing />
        <section aria-label="Project comment threads"><Few of={beads} find={({ title, ref, by }) => `${ref} ${title} ${by ?? ""}`} className="ds-beads">
          {({ key, id, title, ref, says, by, count, closed, age, source }) => <button key={key} type="button" id={id} title={title} aria-label={[ref, title].filter(Boolean).join(" ")} aria-expanded={reading?.key === key} aria-describedby={`${id}-about`} onClick={() => open(key)}>
            <b>{title}</b>
            <q>{says}</q>
            <small id={`${id}-about`}>{by && <Face of={by} />}<span>{[by ?? source, `${count} ${count === 1 ? "comment" : "comments"}`, closed ? "closed" : age].filter(Boolean).join(", ")}</span></small>
          </button>}
        </Few></section>
        <More />
      </div>
      <div className="ds-strand ds-reads">{reading ? <Reading /> : threads.length > 0 && <p className="ds-unread">Choose a thread to read it here.</p>}</div>
    </div>
  </section>;
}
