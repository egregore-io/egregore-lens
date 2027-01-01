import { X } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { ThemeView } from "@/ui/theme-views/ThemeView";

const COMPONENTS = { Face: ({ of }: { of: { seed: string } }) => <Identicon seed={of.seed} /> };
const NO_PARTS = {};
export type AccessOffer = typeof COMPONENTS;

export type AccessView = Readonly<{
  /** What it opens is there: a press closes it. */
  open: boolean;
  /** The agents written to last, at most three. `waits`: it asked the person something. */
  hand: readonly Readonly<{ key: string; name: string; seed: string; waits: boolean }>[];
  /** How many things need the person, and how many are only new. */
  waiting: number;
  news: number;
  /** The agent whose small chat is pinned here. */
  held: string | null;
}>;

/** What stands on the button in the corner. The button, the fan and all that it opens stay those of Lens; a theme dresses them with styles: `.lens-access`. */
export function AccessPlace({ given }: { given: AccessView }) {
  return <ThemeView place="access" given={given} components={COMPONENTS} parts={NO_PARTS}><X aria-hidden="true" /></ThemeView>;
}
