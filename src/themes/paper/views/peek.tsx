import type { PeekOffer } from "@/ui/features/references/chips/PeekPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./peek.css";

const { Body, Facts, Foot, Label, Mark, PeekBody, PeekFoot, PeekHead, Title, Tools } = partsOfLens<PeekOffer>();

/** Each peek is another piece of paper: a badge on a cord, notes on a line, a sheet with two wings, a page with a folded corner. */
export const peekOf = (paper: "agent" | "channel" | "decision" | "file") => function Peek({ title }: { title: string }) {
  return <div className="pp-peek" data-paper={paper}><div>
    <PeekHead>
      <div className="pp-peek-bar"><span>{paper !== "agent" && <Mark />}<Label /></span><Tools /></div>
      {paper === "agent" && <div className="pp-peek-face"><Mark /></div>}
      <div className="pp-peek-name" title={title}><Title /></div>
      <div className="pp-peek-facts"><Facts /></div>
    </PeekHead>
    <PeekBody><Body /></PeekBody>
    <PeekFoot><Foot /></PeekFoot>
  </div></div>;
};
