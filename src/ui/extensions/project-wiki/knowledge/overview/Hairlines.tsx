import { memo } from "react";
import { hairlines } from "./lines";

/** Lines engraved into a plate or a bar. They are drawn once and then stay. */
export const Hairlines = memo(function Hairlines({ width = 1000, height, count, amp, shift, colour, className }: { width?: number; height: number; count: number; amp: number; shift?: number; colour?: string; className?: string }) {
  return <svg className={`kbo-hair ${className ?? ""}`} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true" stroke={colour}>{hairlines(width, height, count, amp, shift).map(({ d, opacity }, index) => <path key={index} d={d} opacity={opacity} />)}</svg>;
});
