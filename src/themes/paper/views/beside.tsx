import type { BesideOffer, BesideView } from "../../../../plugins/lens.nexus/ui/BesidePlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./beside.css";

const { Actions, Back, Face, Files, Helpers, Identity, Now, Part, Place } = partsOfLens<BesideOffer>();

/** A photograph of the project with the agent's name under it, and below it a folded sheet: a fold for what goes on, for the files and for who helps. */
export default function Beside({ name, project, stale, opened, open, sections, files, helpers }: BesideView) {
  return <div className="pp-view pp-beside" data-stale={stale ? "" : undefined}>
    <header>
      <Place of={project} />
      <div><Back /><div><Face /><div><Identity />{project && <small title={project}>{project}</small>}</div></div><Actions /></div>
    </header>
    <div className="pp-folds">{opened ? <section className="pp-beside-part"><Part /></section> : <>
      <section aria-label="Now"><h3>Now</h3><Now /></section>
      {files > 0 && <section aria-label="Files"><h3>Files<small>{files}</small></h3><Files />
        {files > 3 && <button type="button" className="lens-view-more" onClick={() => open("files")}>Show all {files}</button>}</section>}
      {helpers > 0 && <section aria-label={`Beside ${name}`}><h3><span title={name}>Beside {name}</span><small>{helpers}</small></h3><Helpers />
        {helpers > 3 && <button type="button" className="lens-view-more" onClick={() => open("help")}>Show all {helpers}</button>}</section>}
    </>}</div>
    <nav aria-label="Parts of the brief">
      {sections.map(({ id, label, Icon, count, attention }) => <button key={label} type="button" aria-pressed={opened === id} data-attention={attention ? "" : undefined} onClick={() => open(id)}>
        <Icon aria-hidden="true" /><span>{label}</span>{count > 0 && <small>{count}</small>}
      </button>)}
    </nav>
  </div>;
}
