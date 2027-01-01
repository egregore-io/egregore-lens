import { useId, useState } from "react";
import type { PagesOffer, PagesView } from "@/ui/extensions/project-wiki/PagesPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./pages.css";

const { All, Face, Few, Head, NoPages, Passage, Picture, Ranking, Writers } = partsOfLens<PagesOffer>();
/** So many kinds have a folder of their own; whoever has made many gets the others by a key. */
const FOLDERS = 9;

/** A newspaper on the left page, and on the right one the folders: every kind of page has its own. */
export default function Pages({ searching, loaded, hero, also, kinds }: PagesView) {
  const [chosen, choose] = useState<string | null>(null), id = useId();
  const unfolded = chosen ?? (kinds.find((kind) => kind.news) ?? [...kinds].sort((a, b) => b.count - a.count)[0])?.id;
  return <div className="lens-nerve-home nerve-deco-home pp-view pp-pages">
    <Head /><Ranking /><Passage />
    {!searching && <div className="pp-spread">
      <section className="pp-page" data-left="" aria-label="Featured page">
        <header className="pp-mast"><p>The pages</p><small><span>{new Intl.DateTimeFormat("en", { weekday: "long", day: "numeric", month: "long" }).format(new Date())}</span><span>{loaded ? `${kinds.reduce((sum, kind) => sum + kind.count, 0)} pages` : ""}</span></small></header>
        <Picture kind="section" name={hero?.section ?? "plans"} />
        {hero ? <article>
          <small>{hero.about}</small>
          <h2><button type="button" title={hero.title} onClick={hero.read}>{hero.title}</button></h2>
          {hero.lead && <p>{hero.lead}</p>}
          <div><button type="button" className="pp-key" data-main="" onClick={hero.read}>Read and comment</button>{hero.next && <button type="button" className="pp-key" onClick={hero.next}>Next new one</button>}</div>
        </article> : <NoPages />}
        {also.length > 0 && <section className="pp-news" aria-label="Also new">
          <Few of={also} shown={2} className="pp-cols">{({ key, section, who, title, about, open }) => <button key={key} type="button" title={title} onClick={open}>
            <small>{!section && who && <Face of={who} />}<span>{about}</span></small><b>{title}</b>
          </button>}</Few>
        </section>}
      </section>
      <section className="pp-page" data-right="" aria-label="Page collections">
        <Few of={kinds} shown={FOLDERS} find={(kind) => kind.name} className="pp-folders">{(kind) => {
          const at = kinds.indexOf(kind), open = kind.id === unfolded;
          return <section key={kind.id} data-open={open ? "" : undefined} data-paper={at % 5} style={{ "--at": Math.min(at, FOLDERS - 1) } as never}>
            <h3><button type="button" aria-expanded={open} aria-controls={open ? id : undefined} title={kind.name} onClick={() => choose(open ? "" : kind.id)}>
              <span>{kind.name}</span><small>{loaded ? kind.count : ""}</small>{kind.news && <i role="img" aria-label="Something new" />}
            </button></h3>
            <div id={open ? id : undefined}>{open && <>
              <Picture kind="section" name={kind.id} />
              <ul>{kind.latest.map((page) => <li key={page.key}><button type="button" title={page.title} onClick={page.open}><span>{page.title}</span><small>{page.news ? <em>New</em> : page.when}</small></button></li>)}
                {!kind.latest.length && <li>Nothing in it yet.</li>}</ul>
              <button type="button" className="lens-view-more" onClick={kind.open}>{kind.count > kind.latest.length ? `Show all ${kind.count}` : `Open ${kind.name}`}</button>
            </>}</div>
          </section>;
        }}</Few>
        <Writers />
      </section>
    </div>}
    <All />
  </div>;
}
