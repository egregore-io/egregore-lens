import type { CSSProperties } from "react";

/** One outline inside the other: each a little smaller, a little to the side and turned a little further. */
const OUTLINES = Array.from({ length: 11 }, (_, turn) => {
  const radius = 17.5 - 1.364 * turn;
  return Array.from({ length: 6 }, (_, side) => {
    const angle = ((turn * 8.5 + side * 60) * Math.PI) / 180;
    return `${(24 - .42 * turn + radius * Math.sin(angle)).toFixed(2)},${(24 + .12 * turn - radius * Math.cos(angle)).toFixed(2)}`;
  }).join(" ");
});

/** The line drawing on the button. Its lines turn a little under the pointer. */
export function TurningOutline() {
  return <svg viewBox="0 0 48 48" className="lens-access-outline" aria-hidden="true">
    {OUTLINES.map((points, turn) => <polygon key={points} points={points} strokeOpacity={.95 - turn * .055} style={{ "--turn": turn } as CSSProperties} />)}
  </svg>;
}
