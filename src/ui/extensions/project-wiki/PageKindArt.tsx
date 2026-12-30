import type { CSSProperties } from "react";
import { usePictureFamily } from "../projects-dashboard/projectDesign";
import { NerveDecoArt } from "./NerveDecoArt";
import { SectionArt } from "./SectionArt";

/** The drawing of a page kind in a cover, a poster or a row, from the pictures this project wears. */
export function PageKindArt({ section, className, style }: { section: string; className: string; style?: CSSProperties }) {
  return usePictureFamily() === "starlight"
    ? <SectionArt section={section} className={className} style={{ color: "var(--collection, var(--lens-section-documents))", ...style }} />
    : <NerveDecoArt section={section} className={className} style={style} />;
}
