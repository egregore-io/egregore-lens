import type { WindowOffer, WindowView } from "@/ui/workbench/chrome/WindowPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./window.css";
import "./jobs.css";

const { EveryTab } = partsOfLens<WindowOffer>();

/** Deep water with light from above. What is open lies one behind the other in it; the places float at the bottom. */
export default function Window({ popout }: WindowView) {
  return <>
    <EveryTab others={2} />
    <div className="ds-window" data-popout={popout ? "" : undefined} aria-hidden="true"><i /><i /><i /></div>
  </>;
}
