import lensMarkDark from "./marks/lens-mark-raised-on-dark.svg";
import lensMarkLight from "./marks/lens-mark-raised-on-light.svg";
import lensSmallDark from "./marks/lens-mark-small-on-dark.svg";
import lensSmallLight from "./marks/lens-mark-small-on-light.svg";
import lensWordDark from "./marks/lens-word-raised-on-dark.svg";
import lensWordLight from "./marks/lens-word-raised-on-light.svg";
import nexusMarkDark from "./marks/nexus-mark-raised-on-dark.svg";
import nexusMarkLight from "./marks/nexus-mark-raised-on-light.svg";
import nexusSmallDark from "./marks/nexus-mark-small-on-dark.svg";
import nexusSmallLight from "./marks/nexus-mark-small-on-light.svg";
import nexusWordDark from "./marks/nexus-word-raised-on-dark.svg";
import nexusWordLight from "./marks/nexus-word-raised-on-light.svg";

const MARKS = {
  lens: { mark: [lensMarkDark, lensMarkLight], small: [lensSmallDark, lensSmallLight], word: [lensWordDark, lensWordLight] },
  nexus: { mark: [nexusMarkDark, nexusMarkLight], small: [nexusSmallDark, nexusSmallLight], word: [nexusWordDark, nexusWordLight] },
};

/** A mark of the brand as it is drawn: never typed, tinted or turned. One file for dark, one for light. */
export function ProductMark({ of, kind, label = "" }: { of: keyof typeof MARKS; kind: "mark" | "small" | "word"; label?: string }) {
  const [dark, light] = MARKS[of][kind];
  return <span className="kb-mark" data-kind={kind} role={label ? "img" : undefined} aria-label={label || undefined}>
    <img src={dark} alt="" data-on="dark" /><img src={light} alt="" data-on="light" />
  </span>;
}
