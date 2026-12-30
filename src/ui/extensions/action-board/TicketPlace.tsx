import type { ReactNode } from "react";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";

const PARTS = namedParts("Parent", "Heading", "Standing", "Notes", "About", "DoneWhen", "Unsaved", "Subtasks", "Belongings", "Extensions",
  "Comments", "Tab", "Updates", "Filter", "Details");
export type TicketOffer = typeof PARTS;
export type TicketParts = Record<keyof TicketOffer, ReactNode>;

export type TicketView = Readonly<{
  title: string;
  /** Its project and its number. */
  place: string;
  /** How it stands, as in a picture of a stage. */
  stage: string;
  editing: boolean;
  /** Whether it says when it is done. */
  criteria: boolean;
  /** Open comments. */
  comments: number;
  /** What was asked for last: "comments", "updates", "details" or a tab. Null: not chosen yet. */
  side: string | null;
  show(side: string): void;
  /** What other plugins add. `Tab` is the chosen one. */
  tabs: readonly Readonly<{ id: string; label: string }>[];
  /** How the tabs are called for somebody who does not see them. */
  sections: string;
}>;

/** A ticket, drawn by the theme when it brings a view for it. */
export function TicketPlace({ given, parts, children }: { given: TicketView; parts: TicketParts; children: ReactNode }) {
  return <ThemeView place="ticket" given={given} components={PARTS} parts={parts}>{children}</ThemeView>;
}
