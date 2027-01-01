import type { BesideOffer, BesideView } from "../../../../plugins/lens.nexus/ui/BesidePlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./beside.css";

const { Actions, Back, Face, Files, Helpers, Identity, Now, Part } = partsOfLens<BesideOffer>();

/** Plates at different depths beside the chat, the nearest with what goes on now, and at the edge the sounding line with every part of the brief. */
export default function Beside({ name, project, stale, opened, open, sections, files, helpers }: BesideView) {
  const now = sections.find(({ id }) => id === null);
  return <div className="ds-view ds-beside" data-stale={stale ? "" : undefined}>
    <div className="ds-beside-plates">
      <header><Back /><div><Face /><div><Identity />{project && <small title={project}>{project}</small>}</div></div><Actions /></header>
      {opened ? <>
        <button type="button" className="ds-lay ds-beside-behind" onClick={() => open(null)}>{now?.label ?? "Now"}</button>
        <section className="ds-lay ds-beside-part" data-near=""><Part /></section>
      </> : <>
        <section className="ds-lay" data-near="" aria-label="Now"><Now /></section>
        {files > 0 && <section className="ds-lay" aria-label="Files"><h3>Changed<small>{files}</small></h3><Files />
          {files > 3 && <button type="button" className="lens-view-more" onClick={() => open("files")}>Show all {files}</button>}</section>}
        {helpers > 0 && <section className="ds-lay" data-far="" aria-label={`Beside ${name}`}><h3><span title={name}>Beside {name}</span><small>{helpers}</small></h3><Helpers />
          {helpers > 3 && <button type="button" className="lens-view-more" onClick={() => open("help")}>Show all {helpers}</button>}</section>}
      </>}
    </div>
    <nav aria-label="Parts of the brief">
      {sections.map(({ id, label, Icon, count, attention, startsGroup }) => <button key={label} type="button" title={label} aria-pressed={opened === id} data-attention={attention ? "" : undefined} data-group={startsGroup ? "" : undefined} onClick={() => open(id)}>
        <Icon aria-hidden="true" /><span>{label}</span>{count > 0 && <small>{count}</small>}
      </button>)}
    </nav>
  </div>;
}
