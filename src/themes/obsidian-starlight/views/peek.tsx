import type { ReactNode } from "react";
import type { PeekOffer } from "@/ui/features/references/chips/PeekPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./peek.css";

const { Body, Facts, Foot, Label, Mark, PeekBody, PeekFoot, PeekHead, Picture, Title, Tools } = partsOfLens<PeekOffer>();

/** Every peek of this theme: a small place as its head with the name on it, the facts on one line below, and then what it holds. */
export function PeekOfPlace({ picture, mark, tools, title, whole, facts, body, foot }: Record<"picture" | "mark" | "tools" | "title" | "facts" | "body" | "foot", ReactNode> & { /** The name as it is, when three lines are not enough. */ whole: string }) {
  return <>
    <PeekHead>
      <div className="sl-peek-place">
        {picture}
        <div className="sl-peek-bar"><span>{mark}</span>{tools}</div>
        <div className="sl-peek-name" title={whole}>{title}</div>
      </div>
      <div className="sl-peek-facts">{facts}</div>
    </PeekHead>
    <PeekBody>{body}</PeekBody>
    <PeekFoot>{foot}</PeekFoot>
  </>;
}

/** The peeks that differ in their place alone. */
export const peekOf = (name: "agent" | "channel" | "decision" | "file") => ({ title }: { title: string }) =>
  <PeekOfPlace whole={title} picture={<Picture kind="peek" name={name} />} mark={<><Mark /><Label /></>} tools={<Tools />} title={<Title />} facts={<Facts />} body={<Body />} foot={<Foot />} />;
