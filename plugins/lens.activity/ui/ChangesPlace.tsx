import type { ReactNode } from "react";
import { TicketChip } from "@/ui/extensions/host";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import { MakerFace } from "./changesParts";
import type { GateKind } from "./changesStore";

const PARTS = namedParts("Keys", "Notices", "Makers", "Opened");
export type ChangesParts = Record<keyof typeof PARTS, ReactNode>;
type Person = Readonly<{ name: string; seed?: string }>;
const COMPONENTS = {
  ...PARTS,
  Face: ({ of }: { of: Person }) => <MakerFace name={of.name} seed={of.seed} />,
  Ticket: ({ name }: { name: string }) => <TicketChip alias={name} />,
};
export type ChangesOffer = typeof COMPONENTS;

export type ShownChange = Readonly<{
  key: string; title: string; by: Person; ticket: string | null; says: string;
  /** It cannot go on. */
  stopped: boolean;
  /** The person has to do something. */
  waits: boolean;
  /** The stages it has been through. */
  passed: readonly string[];
  open(): void;
}>;
export type ShownStage = Readonly<{ id: string; name: string; kind: GateKind; /** What waits for the person comes first. */ changes: readonly ShownChange[] }>;
export type ChangesView = Readonly<{
  headline: string;
  stages: readonly ShownStage[];
  /** What stands beside the stages. Opened, its list is in `Opened`; without `open` it leads to another page. */
  ways: readonly Readonly<{ name: string; says: string; open?: boolean; press(): void }>[];
}>;

/** The first page of the changes. */
export function ChangesPlace({ given, parts, children }: { given: ChangesView; parts: ChangesParts; children: ReactNode }) {
  return <ThemeView place="changes" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}
