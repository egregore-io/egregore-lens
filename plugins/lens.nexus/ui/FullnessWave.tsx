/** How full a conversation is: the loud part is taken, the thin line is room, the mark is where it makes room by itself. */
import { useCallback, type CSSProperties } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives";
import "./fullnessWave.css";

const STRANDS = 9;

function drawFullness({ ctx, width, height, time, ink }: LineSheet, percent: number) {
  const used = (percent / 100) * width;
  if (used <= 1) return;
  const middle = height / 2;
  ctx.strokeStyle = ink;
  for (let strand = 0; strand < STRANDS; strand += 1) {
    const place = strand / (STRANDS - 1);
    ctx.globalAlpha = 0.92 * (1 - place * 0.72);
    ctx.lineWidth = strand ? 0.75 : 1.15;
    ctx.beginPath();
    for (let x = 0; x <= used; x += 1.5) {
      const swing = (middle - 3) * (1 - place * 0.84) * (0.45 + 0.55 * Math.abs(Math.sin(x * 0.019 + 1))) * Math.min(1, (used - x) / 16);
      ctx.lineTo(x, middle + swing * Math.sin(x * 0.13 + place * 1.5 - time * 0.4));
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

export function FullnessWave({ usedPercent, label }: { usedPercent: number | null; label: string }) {
  const percent = Math.max(0, Math.min(100, usedPercent ?? 0));
  const draw = useCallback((sheet: LineSheet) => drawFullness(sheet, percent), [percent]);
  return (
    <span className="nx-fullness" role="img" aria-label={label} style={{ "--nx-fullness-used": `${percent}%` } as CSSProperties}>
      <i aria-hidden="true" />
      <i aria-hidden="true" />
      <LineFigure draw={draw} />
    </span>
  );
}
