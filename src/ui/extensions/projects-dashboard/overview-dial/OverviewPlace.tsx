import { createContext, useContext, type ReactNode, type RefObject } from "react";
import { Identicon } from "@/ui/design/primitives";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import { StageSign, type Part, type Stage } from "./parts";
import { RoomMotion } from "./RoomMotion";

const PARTS = namedParts("Headline", "Keys", "Dial", "Needs", "Tickets", "Changes", "Agents", "Pages", "Threads");
export type OverviewParts = Record<keyof typeof PARTS, ReactNode>;

type RoomState = { within: RefObject<HTMLDivElement>; waits: boolean; opened: Part | null };
const RoomOf = createContext<RoomState | null>(null);
/** Holds the cards. An opened one fills it, and the others wait below. */
export function Room({ children }: { children?: ReactNode }) {
  const { within, waits, opened } = useContext(RoomOf)!;
  return <div ref={within} className="od-room" data-open={opened ?? undefined} data-waits={waits ? "" : undefined}>
    {children}
    <RoomMotion within={within} waits={waits} open={opened !== null} />
  </div>;
}
const COMPONENTS = { ...PARTS, Room, Face: ({ of }: { of: string }) => <Identicon seed={of} />, Sign: ({ of }: { of: Stage }) => <StageSign stage={of} /> };
export type OverviewOffer = typeof COMPONENTS;

export type OverviewView = Readonly<{
  /** One of the six covers. */
  cover: number;
  /** Who has the ticket of the headline. */
  leader: string | null;
  /** Null: not known. */
  done: number | null; total: number | null; onTheWay: number;
  /** In the order of the work, `name` as in a picture of a stage. */
  stages: readonly Readonly<{ name: string; label: string; count: number }>[];
  /** Opens the board. */
  board?(): void;
  /** What needs the person was put away: how much it is, and what brings it back. */
  away: Readonly<{ words: string; back(): void }> | null;
  opened: Part | null;
  /** Opens the card of a part. */
  open(part: Part): void;
}>;

export function OverviewPlace({ given, parts, room, children }: { given: OverviewView; parts: OverviewParts; room: RoomState; children: ReactNode }) {
  return <RoomOf.Provider value={room}>
    <ThemeView place="project.overview" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>
  </RoomOf.Provider>;
}
