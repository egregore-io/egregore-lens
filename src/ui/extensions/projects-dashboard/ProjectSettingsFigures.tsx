import { useCallback } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";

export type SettingsPanelKind = "general" | "team" | "folders" | "connections";

function drawPanelFigure(kind: SettingsPanelKind, sheet: LineSheet) {
  const { ctx, width, height, time, ink } = sheet;
  if (!width || !height) return;

  // Map the 400x500 figure coordinate box with aspect-fill ("slice") scaling.
  const scale = Math.max(width / 400, height / 500);
  const ox = (width - 400 * scale) / 2;
  const oy = (height - 500 * scale) / 2;
  const drift = time * 0.04;

  ctx.save();
  ctx.translate(ox, oy);
  ctx.scale(scale, scale);
  ctx.strokeStyle = ink;
  ctx.lineWidth = 1 / scale;
  ctx.lineJoin = "round";

  for (let k = 0; k < 30; k += 1) {
    ctx.globalAlpha = 0.16 + 0.5 * Math.abs(Math.sin(k * 0.13 + 0.3));
    ctx.beginPath();

    if (kind === "general") {
      const r = 330 * Math.pow(0.925, k);
      const angle = k * 0.055 + Math.sin(drift) * 0.04;
      for (let side = 0; side < 4; side += 1) {
        const a = angle + (side * Math.PI) / 2;
        const x = 200 + r * Math.cos(a);
        const y = 250 + r * Math.sin(a);
        if (side === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    } else if (kind === "team") {
      const t = k / 29;
      const sway = Math.sin(drift + t * 1.2) * 6;
      ctx.moveTo(40 + t * 330, -20);
      ctx.bezierCurveTo(
        -60 + t * 250,
        190 + t * 60 + sway,
        140 + t * 180,
        300 + t * 40 - sway,
        420,
        150 + t * 330,
      );
    } else if (kind === "folders") {
      const y = -60 + k * 21 + Math.sin(drift + k * 0.08) * 2.5;
      ctx.moveTo(-20, y + 90);
      ctx.lineTo(100, y);
      ctx.lineTo(200, y + 90);
      ctx.lineTo(300, y);
      ctx.lineTo(420, y + 90);
    } else {
      const t = k / 29;
      const wave = Math.sin(drift + t * 1.6) * 6;
      ctx.moveTo(-20, 120 + t * 300);
      ctx.bezierCurveTo(
        120,
        480 - t * 420 + wave,
        260,
        60 + t * 420 - wave,
        420,
        400 - t * 300,
      );
    }

    ctx.stroke();
  }

  ctx.restore();
}

export function SettingsPanelFigure({ kind }: { kind: SettingsPanelKind }) {
  const draw = useCallback((sheet: LineSheet) => drawPanelFigure(kind, sheet), [kind]);
  return <LineFigure draw={draw} className="ps-fig" />;
}
