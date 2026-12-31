import type { ReactNode } from "react";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";

/** `Mark` is where the opening of Lens lands, so it has to be there. `Below` is whatever is in the way, with the keys that help. */
const PARTS = namedParts("Settings", "Mark", "Roles", "Greeting", "Message", "Model", "Below");
export type StartOffer = typeof PARTS;
export type StartParts = Record<keyof StartOffer, ReactNode>;

export type StartView = Readonly<{
  /** One can write and it will answer. */
  ready: boolean;
  /** Something has to be answered first, and `Below` asks it. */
  asking: boolean;
}>;

/** The page where a new chat begins. */
export function StartPlace({ given, parts, children }: { given: StartView; parts: StartParts; children: ReactNode }) {
  return <ThemeView place="start" given={given} components={PARTS} parts={parts}>{children}</ThemeView>;
}
