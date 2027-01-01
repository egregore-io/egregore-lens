import type { PluginPanePickerDrawing } from "@/plugin/schema/generated";

/** Line drawings for the folders of the page "New pane", each on a field of 200 by 120. */
const many = (count: number, line: (at: number) => string) =>
  Array.from({ length: count }, (_, index) => line(index / (count - 1))).join("");

const p = (value: number) => value.toFixed(1);

function wave(y: number, height: number, shift: number): string {
  let line = "";
  for (let x = 0; x <= 200; x += 8) line += `${x ? "L" : "M"}${x} ${p(y + height * Math.sin(x / 32 + shift))}`;
  return line;
}

const hexagon = (x: number, y: number, radius: number, turn: number) =>
  Array.from({ length: 6 }, (_, corner) => {
    const angle = turn + (corner * Math.PI) / 3;
    return `${corner ? "L" : "M"}${p(x + radius * Math.cos(angle))} ${p(y + radius * Math.sin(angle))}`;
  }).join("") + "Z";

const GLOBE = 62;

const DRAWINGS: Readonly<Record<PluginPanePickerDrawing, () => string>> = {
  waves: () => many(28, (t) => wave(60, 34 * Math.cos(t * 3.1), t * 2.4)),
  hexagons: () => many(22, (t) => hexagon(138, 58, 8 + t * 82, t * 1.1)),
  sheets: () => many(20, (t) => `M${p(70 + t * 90)} ${p(120 - t * 16)}L${p(96 + t * 92)} ${p(8 + t * 20)}L${p(206 + t * 30)} ${p(26 + t * 22)}`),
  globe: () =>
    many(15, (t) => {
      const x = GLOBE * Math.cos(t * Math.PI);
      return `M140 -4A${p(Math.abs(x))} ${GLOBE} 0 0 ${x > 0 ? 1 : 0} 140 120`;
    }) +
    many(12, (t) => {
      const y = -4 + t * 124;
      const half = Math.sqrt(Math.max(0, GLOBE * GLOBE - (y - 58) ** 2));
      return `M${p(140 - half)} ${p(y)}H${p(140 + half)}`;
    }),
  steps: () => many(20, (t) => `M${p(20 + t * 150)} ${p(124 - t * 104)}v-${p(10 + t * 8)}h22`),
  ribbons: () => many(26, (t) => `M0 ${p(8 + t * 54)}C70 ${p(20 + t * 44)} 90 ${p(80 + t * 6)} 200 ${p(40 + t * 70)}`),
  layers: () => many(14, (t) => {
    const y = 14 + t * 78;
    return `M130 ${p(y - 22)}L198 ${p(y)}L130 ${p(y + 22)}L62 ${p(y)}Z`;
  }),
  rings: () => many(20, (t) => {
    const radius = 24 + t * 118;
    return `M204 ${p(134 - radius)}A${p(radius)} ${p(radius)} 0 0 0 ${p(204 - radius)} 134`;
  }),
  rays: () => many(24, (t) => {
    const angle = -1.25 + t * 1.5;
    return `M40 126L${p(40 + 190 * Math.cos(angle))} ${p(126 + 190 * Math.sin(angle))}`;
  }),
  dial: () => many(40, (t) => {
    const angle = t * 6.28;
    return `M${p(140 + 22 * Math.cos(angle))} ${p(58 + 22 * Math.sin(angle))}L${p(140 + 68 * Math.cos(angle + 0.6))} ${p(58 + 68 * Math.sin(angle + 0.6))}`;
  }),
  strands: () => many(28, (t) => `M${p(60 + t * 150)} -6C${p(20 + t * 150)} 40 ${p(110 + t * 110)} 70 ${p(50 + t * 160)} 130`),
  frames: () => many(14, (t) => `M${p(60 + t * 50)} ${p(10 + t * 30)}h${p(120 - t * 70)}v${p(90 - t * 50)}h-${p(120 - t * 70)}Z`),
};

const drawn = new Map<PluginPanePickerDrawing, string>();

/** The lines of a drawing. A window that names none has the frames. */
export function drawingLines(name: PluginPanePickerDrawing = "frames"): string {
  let lines = drawn.get(name);
  if (lines === undefined) drawn.set(name, (lines = DRAWINGS[name]()));
  return lines;
}
