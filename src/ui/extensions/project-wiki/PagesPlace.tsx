import type { ReactNode } from "react";
import { Identicon } from "@/ui/design/primitives";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";

/** `Head` finds, makes and sets up, `NoPages` says why there is none, `All` is the list of every page with its filters. */
const PARTS = namedParts("Head", "Ranking", "Passage", "NoPages", "Writers", "All");
export type PagesParts = Record<keyof typeof PARTS, ReactNode>;
const COMPONENTS = { ...PARTS, Face: ({ of }: { of: string }) => <Identicon seed={of} /> };
export type PagesOffer = typeof COMPONENTS;

export type PagesView = Readonly<{
  /** Something is looked for: then only the list has the word. */
  searching: boolean;
  loaded: boolean;
  /** What to read next. */
  hero: Readonly<{ section: string; title: string; lead: string; about: string; read(): void; next: (() => void) | null }> | null;
  /** What else is new: a page, or an answer of `who`. */
  also: readonly Readonly<{ key: string; section: string | null; who: string | null; title: string; about: string; open(): void }>[];
  /** Every kind of page. `news`: there is something unread in it. */
  kinds: readonly Readonly<{ id: string; name: string; count: number; news: boolean; open(): void; /** The last three that changed. */ latest: readonly Readonly<{ key: string; title: string; when: string; news: boolean; open(): void }>[] }>[];
  create(): void;
}>;

/** The pages of a project. */
export function PagesPlace({ given, parts, children }: { given: PagesView; parts: PagesParts; children: ReactNode }) {
  return <ThemeView place="pages" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}
