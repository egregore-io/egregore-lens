import type { CSSProperties } from "react";
import type { NewPaneParts, NewPaneView } from "@/ui/workbench/surfaces/newPane/FolderPile";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./new-pane.css";

const { MoreInside, MoreTab, WindowInside, WindowPicture, WindowTab } = partsOfLens<NewPaneParts>();
const TAB = 42, PHOTO = 148, AROUND = PHOTO + 104;

/** A notebook: the sheet that is open, and beside it the coloured tabs of all the others. */
export default function NewPane({ fit, raised }: NewPaneView) {
  const { rows, own, more } = fit(TAB, AROUND, true), sheets = [...own, ...(more.length ? [null] : [])];
  const at = Math.max(0, sheets.findIndex((sheet) => (sheet?.id ?? "more") === raised)), open = sheets[at] ?? null, id = open?.id ?? "more";
  return <div className="pp-pane" style={{ minBlockSize: Math.max(sheets.length * TAB + 16, AROUND + rows * 50), "--rows-seen": rows } as CSSProperties}>
    <section key={id} aria-label={open?.title ?? "More"} data-folder={id} data-raised="" data-more={open ? undefined : ""} data-hue={open?.hue} data-empty={open && !open.facts.rows.length ? "" : undefined}>
      <div className="pp-pane-photo"><WindowPicture of={open} /></div>
      <h2>{open?.title ?? "More"}</h2>
      {open ? <WindowInside of={open} rows={rows} /> : <MoreInside of={more} rows={rows} />}
    </section>
    <div className="pp-pane-tabs">
      {sheets.map((sheet, index) => <div key={sheet?.id ?? "more"} data-folder={sheet?.id ?? "more"} data-on={index === at || undefined}>
        {sheet ? <WindowTab of={sheet} raised={index === at} /> : <MoreTab count={more.length} raised={index === at} />}
      </div>)}
    </div>
  </div>;
}
