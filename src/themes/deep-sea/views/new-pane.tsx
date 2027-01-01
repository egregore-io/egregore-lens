import type { CSSProperties } from "react";
import type { NewPaneParts, NewPaneView } from "@/ui/workbench/surfaces/newPane/FolderPile";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./new-pane.css";

const { MoreInside, MoreTab, WindowInside, WindowPicture, WindowTab } = partsOfLens<NewPaneParts>();
const PEEP = 40, HEAD = 104, AROUND = HEAD + 44;

/** Plates in the water. One is near, with its figure; the others lie behind it, the further the narrower, and look out above and below. */
export default function NewPane({ fit, raised, raise }: NewPaneView) {
  const { rows, own, more } = fit(PEEP, AROUND), plates = [...own, ...(more.length ? [null] : [])], deep = AROUND + rows * 50;
  const at = Math.max(0, plates.findIndex((plate) => (plate?.id ?? "more") === raised));
  return <div className="ds-pane" style={{ blockSize: (plates.length - 1) * PEEP + deep, "--rows-seen": rows } as CSSProperties}>
    {plates.map((plate, index) => {
      const id = plate?.id ?? "more", away = Math.abs(index - at), up = away === 0;
      return <section key={id} aria-label={plate?.title ?? "More"} data-folder={id} data-raised={up || undefined} data-more={plate ? undefined : ""} data-hue={plate?.hue} data-empty={plate && !plate.facts.rows.length ? "" : undefined}
        style={{ blockSize: deep, zIndex: plates.length - away, transform: `translateY(${index * PEEP}px)` }} onClick={up ? undefined : () => raise(id)}>
        <i style={{ transform: `scaleX(${Math.max(.72, 1 - away * .045)})` }} data-far={away > 1 || undefined} />
        {up && <div className="ds-pane-figure"><WindowPicture of={plate} /></div>}
        <div className="ds-pane-name" style={{ transform: `translateY(${index > at ? deep - PEEP : 0}px)` }}>{plate ? <WindowTab of={plate} raised={up} /> : <MoreTab count={more.length} raised={up} />}</div>
        {plate ? <WindowInside of={plate} rows={rows} /> : <MoreInside of={more} rows={rows} />}
      </section>;
    })}
  </div>;
}
