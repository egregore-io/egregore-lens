import type { PagesOffer, PagesView } from "@/ui/extensions/project-wiki/PagesPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./pages.css";

const { All, Face, Few, Head, NoPages, Passage, Ranking, Writers } = partsOfLens<PagesOffer>();
type Kind = PagesView["kinds"][number];
/** So many kinds stand around the shell, over this many degrees. */
const RIBS = 7, SPREAD = 138;

const Rib = ({ of: kind, loaded, at }: { of: Kind; loaded: boolean; at?: Readonly<{ x: number; y: number }> }) => <button type="button" title={kind.name} onClick={kind.open} style={at && { "--x": `${at.x.toFixed(2)}%`, "--y": `${at.y.toFixed(2)}%` } as never}>
  <b>{loaded ? kind.count : ""}</b><span>{kind.name}</span>{kind.news && <i role="img" aria-label="Something new" />}
</button>;

/** The kinds of pages stand at the ribs of a shell, and what to read next is its pearl. */
export default function Pages({ searching, loaded, hero, also, kinds }: PagesView) {
  const ribs = kinds.slice(0, RIBS), further = kinds.slice(RIBS);
  return <div className="lens-nerve-home nerve-deco-home ds-view ds-pages">
    <Head /><Ranking /><Passage />
    {!searching && <>
      <div className="ds-fan">
        <Sculpture form="scallop" at={0} zoom={.86} y={.02} />
        <div className="ds-ribs" role="group" aria-label="Kinds of pages">{ribs.map((kind, at) => {
          const lean = (ribs.length > 1 ? at / (ribs.length - 1) - .5 : 0) * SPREAD * Math.PI / 180;
          return <Rib key={kind.id} of={kind} loaded={loaded} at={{ x: 50 + 38 * Math.sin(lean), y: 84 - 78 * Math.cos(lean) }} />;
        })}</div>
        <article className="ds-lay ds-pearl" data-near="">{hero ? <>
          <small>{hero.about}</small>
          <h2><button type="button" title={hero.title} onClick={hero.read}>{hero.title}</button></h2>
          {hero.lead && <p>{hero.lead}</p>}
          <div><button type="button" className="ds-key" data-main="" onClick={hero.read}>Read it</button>{hero.next && <button type="button" className="ds-key" onClick={hero.next}>Later</button>}</div>
        </> : <NoPages />}</article>
      </div>
      {further.length > 0 && <nav aria-label="Further kinds of pages"><Few of={further} find={(kind) => kind.name} className="ds-ribs-further">{(kind) => <Rib key={kind.id} of={kind} loaded={loaded} />}</Few></nav>}
      {also.length > 0 && <section className="ds-also" aria-label="Also new">
        <h2>Also new</h2>
        <Few of={also} find={({ title, about }) => `${title} ${about}`} className="ds-drift">{({ key, section, who, title, about, open }) => <button key={key} type="button" className="ds-lay" title={title} onClick={open}>
          <small>{!section && who && <Face of={who} />}<span>{about}</span></small><b>{title}</b>
        </button>}</Few>
      </section>}
      <Writers />
    </>}
    <All />
  </div>;
}
