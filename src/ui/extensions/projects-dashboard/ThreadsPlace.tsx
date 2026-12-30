import type { ReactNode } from "react";
import { Identicon } from "@/ui/design/primitives";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";

/** `Reading` is the chosen conversation with its keys, `Nothing` says why there is none, `More` brings the older ones. */
const PARTS = namedParts("New", "Sources", "Status", "Find", "Narrow", "Authors", "Problems", "Nothing", "More", "Reading");
export type ThreadsParts = Record<keyof typeof PARTS, ReactNode>;
const COMPONENTS = { ...PARTS, Face: ({ of }: { of: string }) => <Identicon seed={of} /> };
export type ThreadsOffer = typeof COMPONENTS;

export type ShownThread = Readonly<{
  key: string;
  /** What opens it carries this id: the conversation is named after it. */
  id: string;
  /** What it is about: task, decision, page, file, file_range, file_mark or element. */
  kind: string; source: string;
  title: string; ref: string;
  /** The beginning of the last comment, and who wrote it. */
  says: string; by: string | null;
  count: number; closed: boolean; age: string;
}>;
export type ThreadsView = Readonly<{
  /** How many are open, in words. */
  count: string;
  project: string | null;
  threads: readonly ShownThread[];
  open(key: string): void;
  reading: (ShownThread & { close(): void }) | null;
}>;

export function ThreadsPlace({ given, reading, parts, children }: { given: Omit<ThreadsView, "reading">; reading: ThreadsView["reading"]; parts: ThreadsParts; children: ReactNode }) {
  return <ThemeView place="threads" given={{ ...given, reading }} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}
