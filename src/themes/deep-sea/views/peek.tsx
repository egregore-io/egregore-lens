import type { PeekOffer } from "@/ui/features/references/chips/PeekPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import type { FormName, Point } from "../forms";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./peek.css";

const { Body, Facts, Foot, Label, Mark, PeekBody, PeekFoot, PeekHead, Title, Tools } = partsOfLens<PeekOffer>();
type Sight = { form: FormName; at: number; zoom: number; y?: number; turn?: Point };
/** The body that rises behind each kind of peek. */
export const CRESTS = {
  ticket: { form: "nautilus", at: 6, zoom: 1.15, turn: [.2, .1, .9] }, agent: { form: "jellyfish", at: 27, zoom: 1.12, y: .02 },
  decision: { form: "scallop", at: 0, zoom: 1.04 }, channel: { form: "wave", at: 16, zoom: 1.5, y: -.06 }, file: { form: "urchin", at: 21, zoom: 1.1, turn: [0, .4, 0] },
} as const satisfies Record<string, Sight>;

/** A body rises out of the water, and what it carries lies on plates in two depths. */
export const peekOf = (what: keyof typeof CRESTS) => function Peek({ title }: { title: string }) {
  return <div className="ds-peek" data-carries={what}>
    <Sculpture className="ds-peek-crest" {...CRESTS[what]} />
    <div className="ds-peek-near">
      <PeekHead>
        <div className="ds-peek-bar"><span>{what !== "agent" && <Mark />}<Label /></span><Tools /></div>
        {what === "agent" && <div className="ds-peek-face"><Mark /></div>}
        <div className="ds-peek-name" title={title}><Title /></div>
        <div className="ds-peek-facts"><Facts /></div>
      </PeekHead>
      <PeekBody><Body /></PeekBody>
    </div>
    <div className="ds-peek-low"><PeekFoot><Foot /></PeekFoot></div>
  </div>;
};
