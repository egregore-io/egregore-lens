import type { SideName } from "@/lib/theme/themeFile";
import { LineDrawing, type Stops } from "@/ui/design/primitives/display/LineDrawing";

const AT = [0, 0.22, 0.41, 0.66, 0.85, 1];
/** Silver for the night and graphite for the day. */
const NIGHT = ["#fafafa", "#939393", "#464646", "#e3e3e3", "#8c8c8c", "#444444"], DAY = ["#7d8488", "#565d61", "#a3a9ad", "#33383b", "#6a7175", "#9aa1a5"]; // lens-style-allow: the colours along the lines of the drawings
const parts = (colour: string) => [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16));

/** The colours along the lines of the figure: silver by night, graphite by day, and tinted by an accent that is not the theme's own. */
export function inksFor(side: SideName, accent?: string): Stops {
  const tint = accent && /^#[0-9a-f]{6}$/i.test(accent) ? parts(accent) : null;
  const mixed = (tone: number, by: number) => Math.min(255, Math.round(side === "light" ? tone * 0.35 + by * 0.65 : tone * by / 255 * 1.06));
  return (side === "light" ? DAY : NIGHT).map((colour, at) => [AT[at]!, tint ? `rgb(${parts(colour).map((tone, i) => mixed(tone, tint[i]!)).join(" ")})` : colour]); // lens-style-allow: mixed from the accent that is on
}

/** The figure of Lens, for a look without a picture of its own. */
export const LookFigure = ({ inks, card, className }: { inks: Stops; card?: boolean; className?: string }) => <LineDrawing name="horizon" whole inks={inks} card={card} className={className} />;
