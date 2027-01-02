import type { ReactNode } from "react";
import { coverIndex } from "@/ui/design/ProjectLandscape";
import { SoftScroll } from "@/ui/design/patterns";
import { Identicon } from "@/ui/design/primitives";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import type { ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { workLine } from "./ProjectsRoomList";
import { waited, type AtWork, type StandsStill } from "./projectsToday";

/** `Menu` opens the list of the projects while the rail does not show it. */
const TODAY = namedParts("Menu", "Facts", "Needs");
const PROJECT = namedParts("Menu", "Back", "Now", "Facts", "Go", "Needs", "Tickets", "Week", "About");
const COMPONENTS = { ...TODAY, ...PROJECT, Face: ({ of }: { of: { seed: string } }) => <Identicon seed={of.seed} />, Scroll: SoftScroll };
export type ProjectsOffer = typeof COMPONENTS;

type Agent = Readonly<{ key: string; name: string; seed: string }>;
type ShownProject = Readonly<{ id: string; name: string; /** One of the six covers. */ cover: number; /** How its work stands, in words. */ line: string; needs: number; working: readonly Agent[] }>;
/** Today: what needs the person, and all projects. */
type TodayView = {
  project: null;
  sentence: string;
  line: string;
  /** Not everything is known yet: an empty list says nothing. */
  reading: boolean;
  /** How many things need the person. */
  matters: number;
  projects: readonly ShownProject[];
  still: readonly Readonly<{ key: string; text: string; note: string; open?(): void }>[];
  working: readonly (Agent & Readonly<{ text: string; note: string; open(): void }>)[];
  open(id: string): void;
};
export type ProjectsView = TodayView | { project: ShownProject; needs: boolean };

export function shownProject(card: ProjectsHomeCardRow, working: readonly AtWork[], now: number): ShownProject {
  const { id, name } = card.project;
  return { id, name, cover: coverIndex(id, card.cover), line: workLine(card, now), needs: card.needs ?? 0, working: working.filter(agent => agent.project.id === id) };
}

/** Today, drawn by the theme when it brings a view for it. */
export function TodayPlace({ cards, working, still, openStill, choose, now, parts, children, ...known }: Pick<TodayView, "sentence" | "line" | "reading" | "matters"> & {
  cards: readonly ProjectsHomeCardRow[]; working: readonly AtWork[]; still: readonly StandsStill[]; now: number;
  openStill(one: StandsStill): (() => void) | undefined; choose(id: string): void;
  parts: Record<keyof typeof TODAY, ReactNode>; children: ReactNode;
}) {
  const given: TodayView = {
    ...known, project: null, open: choose, projects: cards.map(card => shownProject(card, working, now)),
    still: still.map(one => ({ key: one.key, text: one.text, note: `${one.project.name}, ${waited(now - one.since)}`, open: openStill(one) })),
    working: working.map(({ project, ...agent }) => ({ ...agent, note: project.name })),
  };
  return <ThemeView place="projects" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}

/** One project of the Projects page. */
export function ProjectPlace({ parts, children, ...given }: Exclude<ProjectsView, TodayView> & { parts: Record<keyof typeof PROJECT, ReactNode>; children: ReactNode }) {
  return <ThemeView place="projects" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}
