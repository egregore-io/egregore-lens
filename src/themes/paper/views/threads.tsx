import { MessageSquare } from "lucide-react";
import type { ThreadsOffer, ThreadsView } from "@/ui/extensions/projects-dashboard/ThreadsPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./threads.css";

const { Authors, Face, Few, Find, More, Narrow, New, Nothing, Picture, Problems, Reading, Sources, Status } = partsOfLens<ThreadsOffer>();

/** Every thread is a letter with the face of who wrote last as its stamp. The opened one is read on the right page. */
export default function Threads({ count, threads, open, reading }: ThreadsView) {
  // The one that is read lies among the first ones.
  const at = threads.findIndex(({ key }) => key === reading?.key), letters = at > 2 ? [threads[at]!, ...threads.filter((_, other) => other !== at)] : threads;
  return <section className="pp-view pp-threads" data-reading={reading ? "" : undefined} aria-label="Comment threads"><div className="pp-spread">
    <div className="pp-page" data-left="">
      <header><h1><span className="pp-sign" aria-hidden="true"><MessageSquare /></span>Threads</h1><small>{count}</small><span /><New /></header>
      <div className="pp-threads-find"><Status /><span /><Find /><Narrow /></div>
      <Sources /><Authors /><Problems /><Nothing />
      <section aria-label="Project comment threads"><Few of={letters} find={({ title, ref, by }) => `${ref} ${title} ${by ?? ""}`} className="pp-letters">
        {({ key, id, title, ref, says, by, count, closed, age, source }) => <button key={key} type="button" id={id} title={title} aria-label={[ref, title].filter(Boolean).join(" ")} aria-expanded={reading?.key === key} aria-describedby={`${id}-about`} onClick={() => open(key)}>
          <i aria-hidden="true" />
          <small id={`${id}-about`}>{[by ?? source, `${count} ${count === 1 ? "comment" : "comments"}`, closed ? "closed" : age].filter(Boolean).join(", ")}</small>
          <b>{title}</b>
          <q>{says}</q>
          {by && <span aria-hidden="true"><Face of={by} /></span>}
        </button>}
      </Few></section>
      <More />
    </div>
    <div className="pp-page" data-right="">{reading ? <Reading /> : <div className="pp-unread"><Picture kind="peek" name="channel" />{threads.length > 0 && <p>Open a letter to read it here.</p>}</div>}</div>
  </div></section>;
}
