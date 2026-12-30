import { memo, useMemo } from "react";
import { AGENT_PROGRAMS } from "../agentPrograms";
import { Hairlines } from "./Hairlines";
import { PartIcon } from "./partIcons";
import { useOverview } from "./state";
import { FAULTS, LOST, PART_WORDS, PLACE_NAMES, placeOf, isScreen, questionOf, seatNow, usedSeats, type Process, type Seat, type Sheet } from "./story";

/** How the stack lies. `gap`: how far the sheets are apart. */
export type Lie = Readonly<{ scale: number; gap: number; /** How large the sheet in front becomes. */ forward: number; /** Without a glide, after the drawing got another size. */ still: boolean; slow: boolean; /** The height it has to stay in, where there is little. */ room: number | null }>;
const LEANS = "rotateX(55deg) rotateZ(-23deg)";
/** What a step upwards is on the screen, for sheets that lean by 55 degrees. */
const RISE = .819;

type PlateProps = { sheet: Sheet; agent: string; used: ReadonlySet<string | null>; now: string | null; mood: "good" | "bad" | undefined; lost: string | null; lies: "flat" | "far" | "free"; on: boolean; transform: string; order: number; open(place: Process, part?: string, back?: boolean): void };
const Plate = memo(function Plate({ sheet, agent, used, now, mood, lost, lies, on, transform, order, open }: PlateProps) {
  const { place } = sheet, gone = lost ? LOST[lost] : null, seats = [...sheet.behind, ...sheet.front].filter((seat): seat is Seat => seat !== null);
  const tile = (seat: Seat | null, index: number) => {
    if (!seat) return <i key={index} />;
    const asks = questionOf(place, seat.id, seat.back), name = seat.id === "program" ? AGENT_PROGRAMS.find(entry => entry.id === agent)!.name : PART_WORDS[seat.id].name, here = seat.key === now;
    return <button key={seat.key} type="button" className="kbo-tile" data-seat={seat.key} data-on={here && mood !== "bad" && !lost ? "" : undefined} data-bad={here && mood === "bad" ? "" : undefined} data-lost={gone?.part === seat.id ? "" : undefined} data-idle={used.has(seat.key) ? undefined : ""}
      onClick={event => { event.stopPropagation(); open(place, seat.id, seat.back); }}><PartIcon of={seat.id} agent={agent} /><span>{name}{asks && <small>{asks}</small>}</span></button>;
  };
  return <div className="kbo-plate" data-place={place} data-lies={lies} data-on={on || undefined} data-lost={gone?.sheet === place ? "" : undefined} data-idle={seats.some(seat => used.has(seat.key)) ? undefined : ""} style={{ transform, zIndex: order }} onClick={() => open(place)}>
    <Hairlines width={780} height={236} count={15} amp={11} className="kbo-grain" />
    <div className="kbo-row" data-row="behind">{sheet.behind.map(tile)}</div><div className="kbo-row" data-row="front" data-many={sheet.front.length > 2 || undefined}>{sheet.front.map(tile)}</div>
    <b>{PLACE_NAMES[place]}</b><button type="button" className="kbo-open" aria-label={`Open ${PLACE_NAMES[place]}`} onClick={event => { event.stopPropagation(); open(place); }}>Open</button>
  </div>;
});

export const frontOf = (step: { id: string }, missing: string | null, opening: boolean): Process | null => {
  const place = opening || missing || isScreen(step.id) ? "lens" : placeOf(step.id);
  return place === "lens" ? null : place;
};

/** The processes as sheets that lie over each other. The one the message is in turns to the reader, and its neighbours make room. */
export function Sheets({ lie, open }: { lie: Lie; open: PlateProps["open"] }) {
  const { state: { at, agent, fault, missing, opening }, plan, sheets } = useOverview();
  const step = plan.steps[at], front = frontOf(step, missing, opening), flat = sheets.findIndex(sheet => sheet.place === front), middle = (sheets.length - 1) / 2;
  const used = useMemo(() => usedSeats(plan, sheets), [plan, sheets]), now = seatNow(plan, sheets, at);
  const held = (y: number) => { if (lie.room === null) return y; const most = Math.max(0, lie.room / 2 - 122 * lie.forward); return Math.max(-most, Math.min(most, y)); };
  const mood = step.refused ? (fault && FAULTS[fault].good ? "good" : "bad") : undefined;
  return <div className="kbo-world" data-still={lie.still || undefined} data-slow={lie.slow || undefined}>{sheets.map((sheet, index) => {
    const high = (middle - index) * lie.gap, lies = index === flat ? "flat" : flat < 0 ? "free" : "far";
    const transform = `scale(${lie.scale.toFixed(4)}) ${LEANS} ` + (lies === "flat" ? `rotateZ(23deg) rotateX(-55deg) translate3d(0px, ${held(-high * RISE * .94).toFixed(2)}px, 0px) scale(${lie.forward.toFixed(4)})` : `rotateZ(0deg) rotateX(0deg) translate3d(0px, 0px, ${high + (flat < 0 ? 0 : index < flat ? 62 : -62)}px) scale(1)`);
    // They are stacked by their order and not by their depth: so none cuts into the one that comes forward.
    return <Plate key={sheet.place} sheet={sheet} agent={agent} used={used} now={now?.startsWith(`${sheet.place}:`) ? now : null} mood={mood} lost={missing} lies={lies} on={front === sheet.place} transform={transform} order={lies === "flat" ? 20 : 10 - index} open={open} />;
  })}</div>;
}
