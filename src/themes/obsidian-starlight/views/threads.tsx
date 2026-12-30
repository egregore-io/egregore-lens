import type { ThreadsOffer, ThreadsView } from "@/ui/extensions/projects-dashboard/ThreadsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./threads.css";

const { Authors, Face, Find, More, Narrow, New, Nothing, Picture, Problems, Reading, Sources, Status } = partsOfLens<ThreadsOffer>();

/** A wall of picture cards: each shows what a thread is about. The chosen one opens beside them, under its own picture. */
export default function Threads({ count, threads, open, reading }: ThreadsView) {
  return <section className="sl-view sl-threads" data-reading={reading ? "" : undefined} aria-label="Comment threads">
    <header>
      <h2>Threads<small>{count}</small></h2>
      <Status />
      <span />
      <Find /><Narrow /><New />
    </header>
    <div className="sl-threads-narrow"><Sources /><Authors /></div>
    <Problems />
    <div className="sl-threads-room">
      <div className="sl-threads-wall">
        <Nothing />
        <ul aria-label="Project comment threads">
          {threads.map(({ key, id, kind, title, ref, says, by, count, closed, age, source }) => <li key={key}>
            <button type="button" id={id} title={title} aria-label={[ref, title].filter(Boolean).join(" ")} aria-expanded={reading?.key === key} aria-describedby={`${id}-about`} onClick={() => open(key)}>
              <Picture kind="thread" name={kind} />
              <span>
                <b>{title}</b>
                <q>{says}</q>
                <span id={`${id}-about`}>{by ? <i title={by}><Face of={by} /><em>{by}</em></i> : <i>{source}</i>}<small>{count} {count === 1 ? "comment" : "comments"}{closed ? ", closed" : age && `, ${age}`}</small></span>
              </span>
            </button>
          </li>)}
        </ul>
        <More />
      </div>
      {reading && <div className="sl-threads-reading">
        <Picture key={reading.kind} kind="thread" name={reading.kind} />
        <Reading />
      </div>}
    </div>
  </section>;
}
