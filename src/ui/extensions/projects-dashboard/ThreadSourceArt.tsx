import { useId } from "react";
import { Picture } from "@/ui/theme-views/Picture";

const base = "var(--lens-bg-secondary)";
const light = "var(--lens-text-primary)";
const mix = (a: string, percent: number, b = base) => `color-mix(in srgb, ${a} ${percent}%, ${b})`;
const blue = "var(--lens-project-blue)";
const green = "var(--lens-project-green)";
const pink = "var(--lens-project-pink)";
const indigo = "var(--lens-project-indigo)";
const orange = "var(--lens-project-orange)";
const amber = "var(--lens-project-amber)";

// A collection keeps its own scene as new conversations change the order.
const scenes = {
  task: { x: 470, y: 110, tone: mix(blue, 60, green), glow: mix(amber, 46, light) },
  decision: { x: 448, y: 101, tone: mix(pink, 62, indigo), glow: mix(orange, 68, light) },
  page: { x: 478, y: 118, tone: indigo, glow: mix(pink, 52, light) },
  file: { x: 466, y: 111, tone: mix(green, 72, blue), glow: mix(amber, 52, light) },
  range: { x: 560, y: 102, tone: mix(blue, 70, indigo), glow: mix(blue, 32, light) },
  file_mark: { x: 443, y: 112, tone: mix(orange, 46, pink), glow: mix(amber, 64, light) },
  element: { x: 456, y: 108, tone: mix(indigo, 58, green), glow: mix(orange, 48, light) },
};

type ThreadScene = keyof typeof scenes;

// Group repeated marks in one path per paint, shared by all mounted projects.
const repeat = (count: number, draw: (i: number) => string) => Array.from({ length: count }, (_, i) => draw(i)).join("");
const stars = repeat(78, i => `M${(i * 137) % 760} ${(i * i * 3 + 29 * i + 17) % 127}h.1`);
const clouds = repeat(18, i => `M${140 + (i * 247) % 620} ${92 + (i * 29) % 65}q40 -5 ${40 + (i * 43) % 120} 0`);
const ripples = repeat(27, i => `M${398 + (i * 37) % 150} ${175 + (i * 19) % 63}h${8 + (i * 41) % 68}`);
const cables = repeat(26, i => {
  const x = 310 + 17 * i;
  return `M${x} 153v-${Math.floor(5 + 25 * Math.cos((x - 474) / 52) ** 4)}`;
});
function ridge(baseY: number, amp: number, phase: number) {
  return "M-4 250" + repeat(87, i => {
    const x = i * 9 - 4;
    return `L${x} ${Math.round(baseY + amp * Math.sin(x / 68 + phase) + 6 * Math.cos(x / 30) + (i * 7) % 5 - 2)}`;
  }) + "V250Z";
}
const hills = [ridge(145, 23, 1), ridge(178, 22, 5), ridge(221, 19, 1)];
const trees = [280, 310, 337, 347, 635, 658, 668, 703, 719, 728, 745, 760];

function Landmark({ kind, ink, sun, mid }: { kind: ThreadScene; ink: string; sun: string; mid: string }) {
  switch (kind) {
    case "task": return <>
      <path d="M0 171H760V240H0Z" fill={mid}/>
      <path d="M250 152H760M310 149Q426 151 474 116Q548 163 636 109Q706 155 780 145M474 179V105M636 178V99" stroke={ink} strokeWidth="4" fill="none"/>
      <path d={cables} stroke={ink} strokeWidth="1.4"/>
      <path d={ripples} stroke={sun} opacity=".4"/>
    </>;
    case "decision": return <>
      <path d="M468 200 540 155H600L701 200Z M530 159V121A41 41 0 0 1 612 121V159Z"/>
      <path d="M568 78Q594 95 591 123H581Q585 100 560 78Z M552 138h9v10h-9zm23 0h9v10h-9zm22 0h8v10h-8z" fill={sun}/>
      <path d="M520 124H622" stroke={ink} strokeWidth="7"/>
    </>;
    case "page": return <>
      <path d="M280 224 450 195 532 172 600 162 680 181 760 210V240H280Z"/>
      <g transform="translate(557 83)">
        <path d="M-15 107 0 0 15 107M-10 72 12 90H-12L9 70H-9L6 48H-6L4 30H-4" fill="none" stroke={ink} strokeWidth="2.7"/>
        <circle r="4.5" fill={sun}/>
        <path d="M11 -11q11 11 0 22M-11 -11q-11 11 0 22M20 -20q20 20 0 40M-20 -20q-20 20 0 40M32 -32q32 32 0 64M-32 -32q-32 32 0 64" stroke={sun} strokeLinecap="round" fill="none" opacity=".8" strokeWidth="1.55"/>
      </g>
      <path d="M-8 170Q294 2 557 83M-8 185Q294 -59 557 83" fill="none" stroke={sun} opacity=".48"/>
      {[[254, 70], [346, 60], [444, 62], [522, 74]].map(([x, y]) =>
        <g key={x} fill={sun}><circle cx={x} cy={y} r="3"/><circle cx={x} cy={y} r="7" opacity=".24"/></g>)}
    </>;
    case "file": return <>
      <path d="M0 171H760V240H0Z" fill={mid}/>
      <path d={ripples} stroke={sun} opacity=".4"/>
      <path d="M470 212 570 169 641 177 760 222V240H470Z M550 187 560 103H586L596 187Z M552 96H594V104H552Z M555 96V75L573 62 591 75V96Z"/>
      <path d="M559 79h7v13h-7zm10 0h8v13h-8zm11 0h7v13h-7zM570 125h6v9h-6z" fill={sun}/>
      <path d="M559 79 310 42V123L559 92Z" fill={sun} opacity=".22"/>
    </>;
    case "range": return <>
      <path d="M302 203 425 109 466 144 542 80 628 160 672 130 760 205V240H302Z"/>
      <path d="M486 127 542 80 586 121 546 105 534 116 524 108Z M401 127 425 109 449 130 424 120Z" fill={sun}/>
      <path d="M310 208 470 154 600 181 709 156 760 209Z" fill={mid} opacity=".65"/>
    </>;
    case "file_mark": return <>
      <path d="M547 129C539 113 515 102 515 76A42 42 0 0 1 599 76C599 102 575 113 567 129Z M548 138H566L564 149H550Z"/>
      <path d="M552 128C541 104 519 56 557 34C535 59 549 94 555 128Z M562 128C573 104 595 56 557 34C579 59 565 94 559 128Z" fill={sun}/>
      <path d="M547 128 550 139M567 128 564 139" stroke={ink} strokeWidth="2"/>
    </>;
    case "element": return <>
      <path d="M470 212 540 176H640L760 216V240H470Z M548 180V138H590V180Z M592 180V138H634V180Z M570 136V94H612V136Z"/>
      <path d="M562 152h14v14h-14zm44 0h14v14h-14zM584 108h14v14h-14z" fill={sun}/>
      <path d="M591 94V72M591 72l14 6-14 6" fill="none" stroke={ink} strokeWidth="2.6"/>
    </>;
  }
}

export function ThreadSourceArt({ kind }: { kind: ThreadScene }) {
  return <Picture kind="thread" name={kind}><Scene kind={kind} /></Picture>;
}

function Scene({ kind }: { kind: ThreadScene }) {
  const id = useId().replace(/:/g, "");
  const { x, y, tone, glow } = scenes[kind];
  const ink = mix(tone, 21);
  const sun = mix(amber, kind === "decision" ? 32 : 20, light);
  const mid = mix(tone, 68);
  return <svg data-source={kind} viewBox="0 0 760 240" width="100%" height="100%" preserveAspectRatio="xMaxYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id={id + "sky"} x2="0" y2="1">
        <stop stopColor={mix(tone, 17)}/><stop offset=".46" stopColor={mid}/>
        <stop offset=".78" stopColor={glow}/><stop offset="1" stopColor={ink}/>
      </linearGradient>
      <radialGradient id={id + "halo"}>
        <stop stopColor={sun} stopOpacity=".74"/><stop offset="1" stopColor={glow} stopOpacity="0"/>
      </radialGradient>
      <path id={id + "pine"} d="m0 0-4 11 2-1-6 9 4-1-7 11h9v5h4v-5h9l-7-11 4 1-6-9 2 1Z"/>
    </defs>
    <rect width="760" height="240" fill={`url(#${id}sky)`}/>
    <circle cx={x} cy={y} r="165" fill={`url(#${id}halo)`}/>
    <path d={stars} stroke={light} opacity=".68" strokeWidth="1.6" strokeLinecap="round"/>
    <g fill={sun}>
      {[ [205, 74], [386, 44], [657, 66], [717, 35] ].map(([u, v]) =>
        <path key={u} d={`M${u} ${v}l1-5 1 5 5 1-5 1-1 5-1-5-5-1Z`}/>)}
      <path d={clouds} opacity=".21"/>
      <circle cx={x} cy={y} r="40"/>
      <circle cx={x} cy={y} r="48" fill="none" stroke={sun} opacity=".35"/>
    </g>
    <path d={hills[0]} fill={mix(mid, 70, glow)}/>
    <path d={hills[1]} fill={mix(tone, 43)}/>
    <g fill={ink}>
      <Landmark kind={kind} ink={ink} sun={sun} mid={mid}/>
      <path d={hills[2]}/>
      {trees.map((u, i) => {
        const scale = [1.8, 3, 1, 2.4][i % 4];
        return <use key={u} href={"#" + id + "pine"} transform={`translate(${u} ${235 - 30 * scale}) scale(${scale})`}/>;
      })}
    </g>
  </svg>;
}
