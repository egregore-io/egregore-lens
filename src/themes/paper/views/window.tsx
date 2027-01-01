import { ArrowLeft, ArrowRight } from "lucide-react";
import type { WindowOffer, WindowView } from "@/ui/workbench/chrome/WindowPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./window.css";

const { EveryTab } = partsOfLens<WindowOffer>();

/** An open book on a table: the tabs of its sheets above, a divider for every page at the right, and a pocket for the chats. */
export default function Window({ popout, signsOnly, setSignsOnly }: WindowView) {
  const say = signsOnly ? "Show the names of the dividers" : "Show only the signs of the dividers", Arrow = signsOnly ? ArrowLeft : ArrowRight;
  return <>
    <EveryTab />
    <div className="pp-window" data-signs={signsOnly ? "" : undefined} aria-hidden="true" />
    {!popout && <button type="button" className="pp-window-fold" aria-pressed={signsOnly} aria-label={say} title={say} onClick={() => setSignsOnly(!signsOnly)}><Arrow aria-hidden="true" /><span>Narrow</span></button>}
  </>;
}
