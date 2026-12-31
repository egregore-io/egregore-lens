import type { PagesOffer, PagesView } from "@/ui/extensions/project-wiki/PagesPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./pages.css";

const { All, Face, Few, Head, NoPages, Passage, Picture, Ranking, Writers } = partsOfLens<PagesOffer>();

/** What to read next stands in its own place, beside it what else is new. Below, a wall: every kind of page is a place. */
export default function Pages({ searching, loaded, hero, also, kinds, create }: PagesView) {
  return <div className="lens-nerve-home nerve-deco-home sl-view sl-pages">
    <Head /><Ranking /><Passage />
    {!searching && <>
      <div className="sl-pages-top">
        <section className="sl-vista" aria-label="Featured page" data-long={hero && hero.title.length > 48 ? "" : undefined}>
          <Picture kind="section" name={hero?.section ?? "plans"} />
          {hero ? <div className="sl-vista-words">
            <small>{hero.about}</small>
            <h1><button type="button" title={hero.title} onClick={hero.read}>{hero.title}</button></h1>
            {hero.lead && <p>{hero.lead}</p>}
            <div>
              <button type="button" className="nerve-deco-btn is-primary" onClick={hero.read}>Read and comment</button>
              {hero.next && <button type="button" className="nerve-deco-btn" onClick={hero.next}>Next new one</button>}
            </div>
          </div> : <NoPages />}
        </section>
        <section className="sl-pages-also" aria-label="Also new">
          <h2>Also new{also.length > 0 && <small>{also.length}</small>}</h2>
          <Few of={also} className="sl-news">{({ key, section, who, title, about, open }) => <button key={key} type="button" title={title} onClick={open}>
            <span>{section ? <Picture kind="section" name={section} /> : who && <Face of={who} />}</span>
            <span><b>{title}</b><small>{about}</small></span>
          </button>}</Few>
          {loaded && !also.length && <p>Nothing else new yet.</p>}
        </section>
      </div>
      {/* The kinds of a project are few; whoever has made many of their own gets them by a key. */}
      <div className="sl-pages-kinds" role="group" aria-label="Page collections">
        <Few of={[...kinds, null]} shown={kinds.length > 11 ? 7 : 12} find={(kind) => kind?.name ?? "New page"} className="sl-kinds">{(kind) => kind
          ? <button key={kind.id} type="button" title={kind.name} aria-label={`Open ${kind.name}, ${kind.count} ${kind.count === 1 ? "page" : "pages"}${kind.news ? ", something new" : ""}`} onClick={kind.open}>
            <Picture kind="section" name={kind.id} /><b>{kind.name}{kind.news && <i />}</b><span>{loaded ? kind.count : ""}</span>
          </button>
          : <button key="" type="button" className="sl-pages-new" onClick={create}><span aria-hidden="true">+</span><b>New page</b></button>}</Few>
      </div>
      <Writers />
    </>}
    <All />
  </div>;
}
