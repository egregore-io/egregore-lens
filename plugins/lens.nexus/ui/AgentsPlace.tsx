import type { ReactNode } from "react";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import type { AgentStateGroup } from "./agentsPageModel";
import { HarnessMark } from "./components/HarnessMark";
import { Identicon } from "./identicon";

const PARTS = namedParts("Subtitle", "Views", "Find", "New", "Nobody", "List");
export type AgentsParts = Record<keyof typeof PARTS, ReactNode>;
const COMPONENTS = {
  ...PARTS,
  Face: ({ of }: { of: { seed: string } }) => <Identicon name={of.seed} />,
  Program: ({ of, size = 18 }: { of: { id: string }; size?: number }) => <HarnessMark harness={of.id} size={size} decorative />,
};
export type AgentsOffer = typeof COMPONENTS;

export type ShownAgent = Readonly<{ key: string; name: string; seed: string; state: AgentStateGroup; status: string; /** What it does, or why it does nothing. */ says: string; open(): void }>;
export type ShownComputer = Readonly<{
  name: string;
  /** The one Lens runs on. */
  here: boolean;
  count: number;
  /** Who waits comes first, then who works. There can be more of them on the computer: `count`. */
  agents: readonly ShownAgent[];
  /** Leads to the list of all of them. */
  showAll(): void;
  projects: readonly Readonly<{ id: string; name: string; count: number; working: number; waiting: number; open(): void }>[];
  /** Only the agents of this project are shown. */
  project: Readonly<{ name: string; count: number; back(): void }> | null;
}>;
export type AgentsView = Readonly<{
  /** Whether the person wants the places or the list. */
  places: boolean;
  nobody: boolean;
  computers: readonly ShownComputer[];
  programs: readonly Readonly<{ id: string; name: string; count: number; open(): void }>[];
}>;

/** The page of the agents. */
export function AgentsPlace({ given, parts, children }: { given: AgentsView; parts: AgentsParts; children: ReactNode }) {
  return <ThemeView place="agents" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}
