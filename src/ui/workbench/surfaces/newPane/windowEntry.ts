import type { ComponentType } from "react";
import type { PanePickerContribution } from "@/ui/workbench/protocol/panePickerContribution";
import type { PanePickerFacts } from "@/ui/workbench/protocol/panePickerSource";

/** A window on the page, as its folder, its sign in "More" and a found line show it. */
export type WindowEntry = Readonly<{
  id: string;
  title: string;
  Sign: ComponentType<{ className?: string }>;
  hue?: PanePickerContribution["hue"];
  drawing?: PanePickerContribution["drawing"];
  facts: PanePickerFacts;
  /** Why it cannot open yet. */
  waits?: string;
}>;
