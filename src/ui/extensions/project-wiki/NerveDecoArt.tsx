import type { CSSProperties } from "react";
import { Picture } from "@/ui/theme-views/Picture";
import { DecoDrawing } from "@/ui/design/DecoDrawing";

const SECTION_ART_ID: Record<string, string> = {
  plans: "active",
  specs: "nerve",
  briefs: "task",
  reports: "script",
  documents: "backlog",
  rcas: "review",
  decisions: "decision",
};

export function sectionArtId(section: string): string {
  return SECTION_ART_ID[section] ?? "page";
}

/** The drawing of a section, or the theme's own picture of it. */
export function NerveDecoArt(art: { section: string; className?: string; style?: CSSProperties }) {
  return <Picture kind="section" name={art.section} className={art.className}><DecoDrawing name={sectionArtId(art.section)} {...art} /></Picture>;
}
