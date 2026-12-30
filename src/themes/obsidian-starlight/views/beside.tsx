import type { BesideOffer, BesideView } from "../../../../plugins/lens.nexus/ui/BesidePlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./beside.css";

const { Actions, Back, Face, Files, Helpers, Identity, Now, Part, Place } = partsOfLens<BesideOffer>();

/** The project's picture stands beside a chat, with the agent on it. Below: what goes on, the files, who helps, and a key for every other section. */
export default function Beside({ name, project, stale, opened, open, sections, files, helpers }: BesideView) {
  return <div className="sl-view sl-beside" data-stale={stale ? "" : undefined}>
    <header>
      <Place of={project} />
      <Back />
      <div><Face /><div>{project && <small title={project}>{project}</small>}<Identity /></div></div>
    </header>
    <Actions />
    {opened ? <section className="sl-beside-plate sl-beside-part"><Part /></section> : <>
      <section className="sl-beside-plate" aria-label="Now"><h3>Now</h3><Now /></section>
      {files > 0 && <section className="sl-beside-plate" aria-label="Files"><h3>Files<small>{files}</small></h3><Files />
        {files > 3 && <button type="button" className="lens-view-more" onClick={() => open("files")}>Show all {files}</button>}</section>}
      {helpers > 0 && <section className="sl-beside-plate" aria-label={`Beside ${name}`}><h3><span title={name}>Beside {name}</span><small>{helpers}</small></h3><Helpers />
        {helpers > 3 && <button type="button" className="lens-view-more" onClick={() => open("help")}>Show all {helpers}</button>}</section>}
    </>}
    <nav aria-label="Parts of the brief">
      {sections.map(({ id, label, Icon, count, attention }) => <button key={label} type="button" aria-pressed={opened === id} data-attention={attention ? "" : undefined} onClick={() => open(id)}>
        <Icon aria-hidden="true" /><span>{label}</span>{count > 0 && <small>{count}</small>}
      </button>)}
    </nav>
  </div>;
}
