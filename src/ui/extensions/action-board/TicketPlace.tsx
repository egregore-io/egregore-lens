import type { ReactNode } from "react";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";

/** `Mates` are the tickets in the same stage, this one first. */
const PARTS = namedParts("Mates", "Parent", "Heading", "Standing", "Notes", "About", "DoneWhen", "Unsaved", "Subtasks", "Belongings", "Extensions",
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
  /** Whether what happened and what is said belong on the page. Not while they stand in the right rail. */
  beside: boolean;
  /** What other plugins add. `Tab` is the chosen one. */
  tabs: readonly Readonly<{ id: string; label: string }>[];
  /** How the tabs are called for somebody who does not see them. */
  sections: string;
}>;

/** A ticket, drawn by the theme when it brings a view for it. On the phone it has one form, and the theme its picture and colours. */
export function TicketPlace({ given, parts, children }: { given: TicketView; parts: TicketParts; children: ReactNode }) {
  if (usePhoneLayout()) return <>{children}</>;
  return <ThemeView place="ticket" given={given} components={PARTS} parts={parts}>{children}</ThemeView>;
}
