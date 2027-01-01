import type { CSSProperties } from "react";
import type { NewPaneParts, NewPaneView } from "@/ui/workbench/surfaces/newPane/FolderPile";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./new-pane.css";

const { MoreInside, MoreTab, WindowInside, WindowPicture, WindowTab } = partsOfLens<NewPaneParts>();
const STRIP = 48, SKY = 116, AROUND = SKY + 44;

/** Postcards on a table, one over the other. Of each one sees the strip with its name; the one in front shows its whole sky. */
export default function NewPane({ fit, raised, raise }: NewPaneView) {
  const { rows, own, more } = fit(STRIP, AROUND), cards = [...own, ...(more.length ? [null] : [])], deep = AROUND + rows * 50;
  const at = Math.max(0, cards.findIndex((card) => (card?.id ?? "more") === raised));
  return <div className="sl-pane" style={{ blockSize: (cards.length - 1) * STRIP + deep, "--rows-seen": rows } as CSSProperties}>
    {cards.map((card, index) => {
      const id = card?.id ?? "more", up = index === at;
      return <section key={id} aria-label={card?.title ?? "More"} data-folder={id} data-raised={up || undefined} data-more={card ? undefined : ""} data-hue={card?.hue} data-empty={card && !card.facts.rows.length ? "" : undefined}
        style={{ blockSize: deep, transform: `translateY(${index * STRIP + (index > at ? deep - STRIP : 0)}px)` }} onClick={up ? undefined : () => raise(id)}>
        <div className="sl-pane-sky"><WindowPicture of={card} /></div>
        {card ? <WindowTab of={card} raised={up} /> : <MoreTab count={more.length} raised={up} />}
        {card ? <WindowInside of={card} rows={rows} /> : <MoreInside of={more} rows={rows} />}
      </section>;
    })}
  </div>;
}
