import { memo, useId, type ReactNode } from "react";
import { Picture } from "@/ui/theme-views/Picture";

export const COVERS = ["Observatory", "Relay", "Sail", "Forest", "Skyline", "Peaks"] as const;
export function coverIndex(id: string, choice: unknown) {
  const index = COVERS.findIndex((name) => choice === name);
  return index < 0 ? Array.from(id).reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 0) % COVERS.length : index;
}

/** Reserve saved covers first. Distribute defaults in id order, independently
 * of the current sort, search, and Board priorities. Never persist defaults. */
export function portfolioCovers(projects: readonly { id: string; cover?: unknown }[]) {
  const assigned = new Map<string, string>();
  const usage = COVERS.map(() => 0);
  for (const { id, cover } of projects) {
    const index = COVERS.findIndex(name => name === cover);
    if (index < 0) continue;
    assigned.set(id, COVERS[index]);
    usage[index]++;
  }
  for (const { id } of [...projects].sort((a, b) => a.id.localeCompare(b.id))) {
    if (assigned.has(id)) continue;
    let index = coverIndex(id, null);
    const minimum = Math.min(...usage);
    while (usage[index] !== minimum) index = (index + 1) % COVERS.length;
    assigned.set(id, COVERS[index]);
    usage[index]++;
  }
  return assigned;
}

// Keep persisted cover names independent of the illustration order.
const scenes = [0, 1, 4, 2, 3, 5];
const colors = [
  ["var(--lens-project-purple)", "var(--lens-project-indigo)"],
  ["var(--lens-project-blue)", "var(--lens-project-indigo)"],
  ["var(--lens-project-green)", "var(--lens-project-blue)"],
  ["var(--lens-project-orange)", "var(--lens-project-purple)"],
  ["var(--lens-project-indigo)", "var(--lens-project-purple)"],
  ["var(--lens-project-blue)", "var(--lens-project-green)"],
] as const;
export function projectTone(index: number): string {
  return colors[scenes[index] ?? 0][0];
}

/** The cover of a project: the picture of the theme, or the landscape of Lens. */
export function ProjectLandscape({ index }: { index: number }) {
  return <Picture kind="project" index={index} className="pc-scene"><Landscape index={index} /></Picture>;
}

/** Seeded vector art from the Project workspace. Each instance owns its paint IDs. */
const Landscape = memo(function Landscape({ index }: { index: number }) {
  const id = useId().replaceAll(":", "");
  const i = scenes[index] ?? 0;
  const tint = projectTone(index);
  const second = colors[i][1];
  const ink = "var(--lens-bg-primary)";
  const ice = "var(--lens-text-primary)";
  const mix = (a: string, f: number, b = ink) => `color-mix(in srgb, ${a} ${f}%, ${b})`;
  const shapes: ReactNode[] = [];
  const c = (x: number, y: number, r: number, fill = tint, opacity = 1) =>
    shapes.push(<circle key={shapes.length} cx={x} cy={y} r={r} fill={fill} opacity={opacity} />);
  const path = (d: string, fill = ink, opacity = 1) =>
    shapes.push(<path key={shapes.length} d={d} fill={fill} opacity={opacity} />);
  const line = (d: string, stroke = ice, opacity = 0.45, strokeWidth = 1.5) =>
    shapes.push(
      <path key={shapes.length} d={d} fill="none" stroke={stroke} opacity={opacity} strokeWidth={strokeWidth} />,
    );
  const rect = (x: number, y: number, width: number, height: number, fill: string, opacity = 1) =>
    shapes.push(
      <rect key={shapes.length} x={x} y={y} width={width} height={height} fill={fill} opacity={opacity} />,
    );
  const ring = (x: number, y: number, r: number, opacity: number) =>
    shapes.push(
      <circle
        key={shapes.length}
        cx={x}
        cy={y}
        r={r}
        fill="none"
        stroke={ice}
        opacity={opacity}
        strokeWidth={1.3}
      />,
    );
  const paint = (k: string) => "url(#" + id + k + ")";
  const light = mix(second, 52, ice);
  let n = 41 + 83 * i;
  const rnd = () => (n = (Math.imul(1664525, n) + 1013904223) >>> 0) / 4294967296;
  const pt = (x: number, y: number) => Math.round(x) + " " + Math.round(y);
  rect(0, 0, 900, 402, paint("sky"));
  c(630, 174, 355, paint("glow"));
  for (let j = 0; j < 93; j++) {
    let x = Math.floor(rnd() * 900),
      y = Math.floor(rnd() * 200);
    if (j % 19 === 0) path(`M${x} ${y - 7}l1.5 5.5 5.5 1.5-5.5 1.5-1.5 5.5-1.5-5.5-5.5-1.5 5.5-1.5z`, ice, 0.72);
    else c(x, y, 0.45 + rnd() * 1.15, ice, 0.25 + rnd() * 0.6);
  }
  function ridge(y: number, amp: number, col: string, seed = 0) {
    let d = "";
    for (let x = -10; x <= 920; x += 5) {
      const val =
        amp *
        (0.42 * Math.sin(x / 73 + seed) +
          0.23 * Math.sin(x / 36 + seed) +
          0.24 * Math.sin(x / 19 + seed) +
          0.088 * Math.cos(x / 6) +
          rnd() * 0.14);
      d += (d ? "L" : "M") + pt(x, y + val);
    }
    return path(d + "V420H-10Z", col);
  }
  function pines(x: number, y: number, h: number, col = ink) {
    return path(
      `M${x} ${y}l${-h * 0.19} 0 ${h * 0.11} ${-h * 0.31}h${-h * 0.073}l${h * 0.1} ${-h * 0.28}h${-h * 0.045}L${x} ${y - h}l${h * 0.1} ${h * 0.41}h${-h * 0.045}l${h * 0.1} ${h * 0.28}h${-h * 0.07}l${h * 0.11} ${h * 0.31}Z`,
      col,
    );
  }
  function city(y: number, z: number, col: string, lights: boolean) {
    for (let x = 0; x <= 910;) {
      const width = Math.floor(12 + rnd() * 35),
        h = Math.floor(z * (0.27 + rnd() * 0.72) * (0.5 + 0.6 * Math.sin(x / 175) ** 2)),
        base = y - h;
      rect(x, base, width, h + 150, col);
      if (rnd() > 0.5) rect(x + width * 0.2, base - 9, width * 0.52, 9, col);
      if (lights)
        for (let row = 0; row < h / 9; row++)
          for (let k = 0; k < width / 9; k++)
            if (rnd() > 0.78) rect(x + 2 + k * 8, base + 5 + row * 9, 3, 3, light, 0.5);
      x += width - 1;
    }
  }
  if (i === 0) {
    // Aperture over an observatory skyline.
    c(618, 176, 108, paint("orb"));
    ring(618, 176, 122, 0.38);
    ring(618, 176, 152, 0.14);
    for (let k = 0; k < 5; k++)
      shapes.push(
        <ellipse
          key={shapes.length}
          cx="618"
          cy="176"
          rx={174 + k * 9}
          ry={29 + k * 8}
          transform="rotate(-22 618 176)"
          fill="none"
          stroke={ice}
          strokeWidth={k === 1 ? 3 : 1}
          opacity={k === 1 ? 0.82 : 0.32}
        />,
      );
    c(777, 81, 3.6, ice);
    c(448, 219, 4, ice);
    ridge(246, 50, mix(tint, 56), 3);
    city(320, 93, mix(tint, 32), false);
    city(389, 150, mix(tint, 14), true);
    const co = mix(tint, 6);
    path("M499 381L501 326H538V297H556V283H566V255A57 57 0 0 1 680 255V283H694V380Z", co);
    rect(619, 197, 9, 60, mix(tint, 39));
    rect(557, 260, 132, 6, mix(tint, 32));
    for (let x = 577; x < 672; x += 21) rect(x, 282, 11, 8, light, 0.85);
    line("M496 323H539V296H553", ice, 0.25);
  } else if (i === 1) {
    // Network of illuminated peaks.
    c(673, 177, 87, paint("orb"));
    ring(673, 177, 100, 0.35);
    ring(673, 177, 183, 0.21);
    for (let j = 0; j < 8; j++)
      line(
        "M-45 " + (230 - j * 12) + " Q300 " + (25 + j * 14) + " 515 " + (150 + j * 7) + "T970 " + (65 + j * 5),
        light,
        0.26,
      );
    ridge(224, 58, mix(tint, 65), 1.3);
    ridge(277, 95, mix(tint, 45), 4);
    const arr = [
      [144, 220],
      [357, 172],
      [543, 206],
      [702, 141],
      [859, 217],
    ];
    line("M144 220Q242 110 357 172Q450 88 543 206Q603 47 702 141Q790 115 859 217", ice, 0.83, 2.5);
    ridge(319, 63, mix(tint, 24), 0.4);
    arr.forEach(([x, y], k) => {
      const co = mix(tint, k === 3 ? 6 : 18);
      path(`M${x - 29} 378L${x} ${y}L${x + 29} 378L${x} ${y + 35}Z`, co);
      line(`M${x} ${y}V398`, co, 1, 4);
      c(x, y, 5, ice);
      ring(x, y, 12, 0.7);
      ring(x, y, 22, 0.35);
      if (k === 3) ring(x, y, 35, 0.21);
    });
    ridge(348, 33, mix(tint, 9), 2);
  } else if (i === 2) {
    c(587, 153, 93, paint("orb"));
    ridge(221, 72, mix(tint, 54), 2);
    ridge(247, 32, mix(tint, 38), 1.7);
    rect(0, 254, 910, 165, paint("lake"));
    for (let j = 0; j < 98; j++) rect(586 + rnd() * 160 - 85, 255 + rnd() * 148, 6 + rnd() * 60, 1.6, light, 0.35);
    for (let j = 0; j < 55; j++) {
      let x = rnd() * 900;
      pines(x, 323 + x * 0.025, 48 + rnd() * 120 * Math.min(1, Math.abs(x - 580) / 210), mix(tint, 19));
    }
    ridge(335, 50, mix(tint, 9), 1);
  } else if (i === 3) {
    c(576, 180, 129, paint("orb"));
    city(284, 124, mix(tint, 59), false);
    city(330, 176, mix(tint, 27), true);
    const co = mix(tint, 16);
    path("M539 370V154L563 141V110L590 96V64L596 54V96L623 110V141L646 154V370Z", co);
    for (let y = 150; y < 345; y += 12) rect(564, y, 56, 3, light, 0.52);
    city(391, 116, mix(tint, 11), true);
  } else if (i === 4) {
    c(614, 163, 98, paint("orb"));
    ridge(231, 43, mix(tint, 45), 2);
    rect(0, 243, 910, 175, paint("lake"));
    for (let j = 0; j < 145; j++) rect(900 * rnd(), 244 + rnd() * 147, 8 + 50 * rnd(), 1.7, ice, 0.28);
    path("M585 287L711 287L688 305H610Z M647 112L647 278H562Z M655 148L655 278H709Z", mix(tint, 8));
    for (const [x, y] of [
      [462, 113],
      [427, 78],
      [374, 123],
    ])
      line(`M${x} ${y}q11 -3 22 9q8 -12 21 -9`, ink, 0.63, 4);
  } else {
    c(590, 158, 102, paint("orb"));
    ring(590, 158, 126, 0.33);
    ridge(232, 75, mix(tint, 53), 4);
    ridge(295, 65, mix(tint, 27));
    for (const [x, y, w] of [
      [612, 66, 38],
      [560, 134, 31],
      [648, 142, 33],
      [528, 176, 26],
      [697, 187, 25],
    ]) {
      path(`M${x - w} 332V${y + 68}h-6L${x} ${y}L${x + w + 6} ${y + 68}h-6V332Z`, mix(tint, 13));
      rect(x - 4, y + 81, 9, 22, light);
    }
    ridge(298, 78, mix(tint, 8));
  }
  rect(0, 0, 900, 400, paint("shade"));

  return (
    <svg className="pc-scene" aria-hidden="true" viewBox="0 0 900 400" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id={id + "sky"} x2="0" y2="1">
          <stop stopColor={mix(tint, 17)} />
          <stop offset=".333" stopColor={mix(tint, 50)} />
          <stop offset=".667" stopColor={mix(second, 77, tint)} />
          <stop offset="1" stopColor={light} />
        </linearGradient>
        <linearGradient id={id + "orb"} x2="0" y2="1">
          <stop stopColor={ice} />
          <stop offset=".5" stopColor={light} />
          <stop offset="1" stopColor={second} stopOpacity=".4" />
        </linearGradient>
        <radialGradient id={id + "glow"}>
          <stop stopColor={light} stopOpacity=".66" />
          <stop offset=".5" stopColor={second} stopOpacity=".26" />
          <stop offset="1" stopColor={tint} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id + "shade"} x2="0" y2="1">
          <stop stopColor={ink} stopOpacity="0" />
          <stop offset=".5" stopColor={ink} stopOpacity=".12" />
          <stop offset="1" stopColor={ink} stopOpacity=".86" />
        </linearGradient>
        <linearGradient id={id + "lake"} x2="0" y2="1">
          <stop stopColor={mix(tint, 55)} />
          <stop offset="1" stopColor={mix(tint, 12)} />
        </linearGradient>
      </defs>
      {shapes}
    </svg>
  );
});
