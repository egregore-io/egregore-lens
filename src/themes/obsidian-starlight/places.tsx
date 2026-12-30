import type { ReactNode } from "react";
import { Canvas, Glints, ink, kept, moves, Sky, stops, times, trees, Water } from "./draw";

type Moon = readonly [x: number, y: number, r: number, turn?: number];
/** Each place has a moon of its own, its own hills, stars and clouds (`seed`), and trees. A turned moon is a sickle by night, or a half where `half` says so. */
const PLACES = {
  bridge: { moon: [555, 118, 54], seed: 1, trees: [312, 336, 690, 716] },
  observatory: { moon: [398, 60, 24, 156], seed: 2, trees: [300, 322, 350, 668] },
  tower: { moon: [392, 138, 50], seed: 3, trees: [318, 640, 664, 690] },
  lighthouse: { moon: [655, 54, 21, 166], seed: 4, trees: [306, 336, 352, 380] },
  summits: { moon: [662, 62, 30], seed: 5, trees: [304, 320, 346, 668] },
  balloon: { moon: [420, 112, 66], seed: 6, trees: [480, 640, 668, 690] },
  blocks: { moon: [596, 96, 74], seed: 7, trees: [306, 330, 420, 446] },
  road: { moon: [634, 128, 52], seed: 8, trees: [372, 398, 420, 452] },
  site: { moon: [428, 58, 23, 191], seed: 9, trees: [372, 726, 744] },
  camp: { moon: [590, 116, 72], seed: 10, trees: [376, 398, 452, 478, 720, 742] },
  weather: { moon: [694, 56, 25, 14], half: true, seed: 11, trees: [388, 418, 724] },
  library: { moon: [482, 56, 30], seed: 12, trees: [372, 396, 426, 712, 738] },
  crossroads: { moon: [432, 152, 60], seed: 13, trees: [700, 726, 744] },
  storm: { moon: [652, 62, 36], seed: 14, trees: [378, 430, 706, 732] },
} satisfies Record<string, { moon: Moon; half?: boolean; seed: number; trees: number[] }>;
export type Place = keyof typeof PLACES;
export const isPlace = (name: string): name is Place => Object.hasOwn(PLACES, name);

const PINE = [-4, 11, 2, -1, -6, 9, 4, -1, -7, 11, 9, 0, 0, 5, 4, 0, 0, -5, 9, 0, -7, -11, 4, 1, -6, -9, 2, 1];
/** Hills reach beyond the drawing on both sides, for places that are wide and flat. */
const hill = (y: number, high: number, turn: number) => `M-4 250${times(104, (at) => `L${at * 9 - 4} ${Math.round(y + high * Math.sin((at * 9 - 4) / 68 + turn) + 6 * Math.cos((at * 9 - 4) / 30) + (at * 7) % 5 - 2)}`).join("")}V250Z`;
const GROUND = hill(221, 19, 1);
const RIPPLES = times(27, (at) => `M${398 + (at * 37) % 150} ${175 + (at * 19) % 63}h${8 + (at * 41) % 68}`);
const CABLES = times(33, (at) => `M${310 + 17 * at} 153v-${Math.floor(5 + 25 * Math.cos((310 + 17 * at - 474) / 52) ** 4)}`).join("");

const outlines = kept((name: Place) => {
  const { moon: [x, y, r], seed: q, trees: wood } = PLACES[name];
  const dots = times(92, (at) => `M${((at * 137 + q * 61) % 760 + (at < 78 ? 0 : 300)) % 930} ${(at * at * 3 + 29 * at + 17 + q * 23) % 127}h.1`);
  return {
    stars: times(4, (group) => dots.filter((_, at) => at % 4 === group).join("")),
    glints: ([[205, 74], [386, 44], [657, 66], [717, 35]] as const).map(([a, b], at) => [300 + (a * 3 + q * 83 + at * 47) % 440, 16 + (b + q * 17) % 62] as const)
      .filter(([u, v]) => Math.hypot(u - x, v - y) > r + 14).map(([u, v]) => `M${u} ${v}l1-5 1 5 5 1-5 1-1 5-1-5-5-1Z`),
    clouds: times(14, (at) => `M${140 + (at * 247 + q * 97) % 620} ${84 + (at * 29 + q * 13) % 72}q40 -5 ${40 + (at * 43 + q * 19) % 120} 0`).join(""),
    far: hill(143 + (q * 7) % 13, 15 + (q * 5) % 13, 1 + q * 1.9), near: hill(176 + (q * 5) % 9, 14 + (q * 7) % 12, 5 + q * 1.3),
    wood: trees(wood.map((u, at) => { const size = [180, 300, 100, 240][at % 4]!; return [u, 235 - 0.3 * size, size] as const; }), PINE),
  };
});

const lit = { fill: ink("lit") }, dark = ink("ink"), light = ink("lit");
/** What stands in a place, before the nearest hill. */
const MARKS: Record<Place, ReactNode> = {
  bridge: <>
    <path d="M0 171H930V240H0Z" fill={ink("mid")}/><path d="M250 152H930M310 149Q426 151 474 116Q548 163 636 109Q706 155 780 145Q850 150 930 151M474 179V105M636 178V99" stroke={dark} strokeWidth="4" fill="none"/>
    <path d={CABLES} stroke={dark} strokeWidth="1.4"/><Water d={RIPPLES} stroke={light} opacity={0.4}/>
  </>,
  observatory: <>
    <path d="M468 200 540 155H600L701 200Z M530 159V121A41 41 0 0 1 612 121V159Z"/>
    <path d="M568 78Q594 95 591 123H581Q585 100 560 78Z M552 138h9v10h-9zm23 0h9v10h-9zm22 0h8v10h-8z" {...lit}/><path d="M520 124H622" stroke={dark} strokeWidth="7"/>
  </>,
  tower: <>
    <path d="M280 224 450 195 532 172 600 162 680 181 760 210 930 236V240H280Z"/>
    <g transform="translate(557 83)"><path d="M-15 107 0 0 15 107M-10 72 12 90H-12L9 70H-9L6 48H-6L4 30H-4" fill="none" stroke={dark} strokeWidth="2.7"/><circle r="4.5" {...lit}/>
      {["M11 -11q11 11 0 22M-11 -11q-11 11 0 22", "M20 -20q20 20 0 40M-20 -20q-20 20 0 40", "M32 -32q32 32 0 64M-32 -32q-32 32 0 64"].map((d, at) => <path key={d} d={d} stroke={light} strokeLinecap="round" fill="none" strokeOpacity=".6" strokeWidth="1.55" {...moves("twinkle", 6, 1 - at * 0.12)}/>)}</g>
    <path d="M-8 170Q294 2 557 83M-8 185Q294 -59 557 83" fill="none" stroke={light} opacity=".48"/>
    {[[254, 70], [346, 60], [444, 62], [522, 74]].map(([x, y], at) => <g key={x} {...lit}><circle cx={x} cy={y} r="3"/><circle cx={x} cy={y} r="7" fillOpacity=".34" {...moves("twinkle", 6, 0.5 + at * 0.12)}/></g>)}
  </>,
  lighthouse: <>
    <path d="M0 171H930V240H0Z" fill={ink("mid")}/><Water d={RIPPLES} stroke={light} opacity={0.4}/>
    <path d="M470 212 570 169 641 177 760 222 930 236V240H470Z M550 187 560 103H586L596 187Z M552 96H594V104H552Z M555 96V75L573 62 591 75V96Z"/>
    <path d="M559 79h7v13h-7zm10 0h8v13h-8zm11 0h7v13h-7zM570 125h6v9h-6z" {...lit}/><path d="M559 79 310 42V123L559 92Z" {...lit} opacity=".22" {...moves("sway", 13, 0, { r: "4deg", x: "0px", y: "0px", at: "567px 86px" })}/>
  </>,
  summits: <>
    <path d="M302 203 425 109 466 144 542 80 628 160 672 130 760 205 930 232V240H302Z"/><path d="M486 127 542 80 586 121 546 105 534 116 524 108Z M401 127 425 109 449 130 424 120Z" {...lit}/>
    <path d="M310 208 470 154 600 181 709 156 760 209 930 226V232Z" fill={ink("mid")} opacity=".65"/>
  </>,
  balloon: <g {...moves("sway", 13, 0, { r: ".8deg", x: "-3px", y: "-8px", at: "557px 34px" })}>
    <path d="M547 129C539 113 515 102 515 76A42 42 0 0 1 599 76C599 102 575 113 567 129Z M548 138H566L564 149H550Z"/>
    <path d="M552 128C541 104 519 56 557 34C535 59 549 94 555 128Z M562 128C573 104 595 56 557 34C579 59 565 94 559 128Z" {...lit}/><path d="M547 128 550 139M567 128 564 139" stroke={dark} strokeWidth="2"/>
  </g>,
  blocks: <>
    <path d="M470 212 540 176H640L760 216 930 236V240H470Z M548 180V138H590V180Z M592 180V138H634V180Z M570 136V94H612V136Z"/>
    <path d="M562 152h14v14h-14zm44 0h14v14h-14zM584 108h14v14h-14z" {...lit}/><path d="M591 94V72" stroke={dark} strokeWidth="2.6"/>
    <path d="M591 72l14 6-14 6" fill="none" stroke={dark} strokeWidth="2.6" {...moves("sway", 4.6, 0, { r: "6deg", x: "0px", y: "0px", at: "591px 78px" })}/>
  </>,
  road: null, crossroads: <>
    <path d="M583 212V92H591V212Z"/>
    <g {...moves("sway", 6.4, 0, { r: "1.6deg", x: "0px", y: "0px", at: "587px 112px" })}><path d="M592 100H534L518 112 534 124H592Z"/><path d="M540 109H578V115H540Z" {...lit}/></g>
    <g {...moves("sway", 7.6, 0, { r: "-1.6deg", x: "0px", y: "0px", at: "587px 144px" })}><path d="M582 132H640L656 144 640 156H582Z"/><path d="M596 141H634V147H596Z" {...lit}/></g>
  </>,
  site: <>
    <path d="M634 206V138H700V206Z M640 138V122H662V138Z"/><path d="M642 148h10v9h-10zM660 148h10v9h-10zM678 148h10v9h-10zM642 166h10v9h-10zM678 166h10v9h-10z" {...lit}/>
    <path d="M568 212V62M580 212V62M568 80 580 96 568 112 580 128 568 144 580 160 568 176 580 192M574 62V46M574 47 504 66M574 47 682 66" stroke={dark} strokeWidth="2.6" fill="none"/>
    <path d="M500 65H690V72H500Z M504 72h20v14h-20zM564 60h20v16h-20z"/><path d="M569 63h6v8h-6z" {...lit}/>
    <g {...moves("sway", 7, 0, { r: "2deg", x: "-4px", y: "0px", at: "652px 72px" })}><path d="M652 72V106" stroke={dark} strokeWidth="1.8"/><path d="M643 106H661V118H643Z"/></g>
  </>,
  camp: <><path d="M516 204 572 132 628 204Z"/><path d="M572 132 566 122M572 132 579 123" stroke={dark} strokeWidth="2.6"/><path d="M572 146 552 204H590Z" {...lit} {...moves("flicker", 3.8)}/></>,
  weather: <>
    <path d="M612 206V166L636 150 660 166V206Z"/><path d="M628 172h14v13h-14z" {...lit}/><path d="M572 208V84M548 208 572 150 596 208" stroke={dark} strokeWidth="3.4" fill="none"/>
    <g {...moves("sway", 9, 0, { r: "14deg", x: "0px", y: "0px", at: "572px 84px" })}><path d="M572 84H598M572 84 559 61M572 84 559 107" stroke={dark} strokeWidth="2.4"/><circle cx="600" cy="84" r="6"/><circle cx="558" cy="59.5" r="6"/><circle cx="558" cy="108.5" r="6"/></g>
    <g {...moves("sway", 5.4, 0, { r: "4deg", x: "0px", y: "0px", at: "572px 127px" })}><path d="M572 118 540 121V131L572 136Z" {...lit}/><path d="M561 119 552 120V133L561 134.5Z"/></g>
  </>,
  library: <>
    <path d="M508 150 594 104 680 150V160H508Z M500 204H688V214H500Z M510 194H678V204H510Z"/><path d="M526 160H662V194H526Z" {...lit} {...moves("flicker", 6.4)}/>
    <path d="M520 160h12v34h-12zM546 160h12v34h-12zM572 160h12v34h-12zM604 160h12v34h-12zM630 160h12v34h-12zM656 160h12v34h-12z"/><circle cx="594" cy="135" r="7" {...lit}/>
  </>,
  storm: <>
    <path d="M592 210C594 188 590 180 588 172L596 178C598 170 596 166 594 160H600L603 176 612 166C610 176 606 184 606 210Z"/><circle cx="600" cy="158" r="17"/><circle cx="586" cy="166" r="11"/><circle cx="615" cy="165" r="12"/>
  </>,
};
/** What lies on the nearest hill. */
const FRONT: Partial<Record<Place, ReactNode>> = {
  road: <><path d="M350 250 470 206 560 164 634 144 700 158 760 178 930 214V250Z"/>
    <path d="M470 250C500 226 640 226 622 206C606 190 560 194 578 178C592 166 640 166 632 146L637 146C654 168 610 172 602 181C592 191 664 190 668 210C670 230 590 232 584 250Z" {...lit} opacity=".82"/>
    <path d="M604 172V150" stroke={dark} strokeWidth="2.4"/><path d="M604 150l13 4.5-13 4.5" stroke={dark} strokeWidth="2.4" {...moves("sway", 4.6, 0, { r: "6deg", x: "0px", y: "0px", at: "604px 154px" })}/></>,
  crossroads: <path d="M587 214C566 222 520 224 470 250H520C552 232 580 230 590 222C602 232 640 236 668 250H712C666 226 610 222 591 214Z" {...lit} opacity=".7"/>,
  camp: <><path d="M648 212 676 204M650 204 676 212" stroke={dark} strokeWidth="4.5"/>
    <path d="M662 206C650 200 652 188 660 178C661 186 667 186 666 174C676 184 676 201 662 206Z" {...lit} {...moves("sway", 2.6, 0, { r: "3deg", x: "0px", y: "0px", at: "662px 206px" })}/></>,
  storm: <><g stroke={light} strokeWidth="1.5">{["M556 104 546 134M628 106 618 136M568 142 562 160", "M580 106 570 136M652 104 642 134M592 144 586 162", "M604 106 594 136M640 142 634 160"].map((d, at) => <path key={d} d={d} strokeOpacity=".5" {...moves("water", 5 + at * 0.7, at / 3)}/>)}</g>
    <path d="M640 98 624 130H636L626 160 654 122H641L652 98Z" {...lit} opacity=".22"/>
    <path fill={ink("storm")} d="M536 104A21 21 0 0 1 540 62A32 32 0 0 1 596 44A27 27 0 0 1 645 57A24 24 0 0 1 664 104Z" {...moves("drift", 19, 0, { x: "6px" })}/></>,
};
/** Around what the drawing is cut when its room is narrower. */
const SECTIONS: readonly Place[] = ["road", "site", "camp", "weather", "library", "crossroads", "storm"];

export function PlacePicture({ name, id }: { name: Place; id: string }) {
  const place: { moon: Moon; half?: boolean } = PLACES[name], { stars, glints, clouds, far, near, wood } = outlines(name);
  const [x, y, r, turn] = place.moon, url = (part: string) => `url(#${id}${part})`;
  return <Canvas view={`${SECTIONS.includes(name) ? 170 : 115} 0 760 240`}>
    <Sky id={id} width={930} height={240} night={[[0, ink("top")], [0.46, ink("sky")], [0.78, ink("low")], [1, ink("deep")]]} day={[[0, ink("top")], [0.36, ink("sky")], [0.66, ink("low")]]}/>
    <radialGradient id={`${id}h`}>{stops([[0, ink("halo"), 0.74], [1, ink("low"), 0]])}</radialGradient><circle cx={x} cy={y} r={95 + r * 1.7} fill={url("h")}/>
    <g className="sl-night" stroke={ink("star")} strokeWidth="1.6" strokeLinecap="round" opacity=".85">{stars.map((d, at) => <path key={at} d={d} strokeOpacity=".8" {...moves("twinkle", 3.4 + at * 0.9, at * 0.27)}/>)}</g>
    <Glints d={glints} fill={light}/><path d={clouds} fill={ink("cloud")} opacity=".21" {...moves("drift", 26, 0, { x: "9px" })}/>
    {turn === undefined ? <><circle cx={x} cy={y} r={r} {...lit}/><circle cx={x} cy={y} r={r * 1.18} fill="none" stroke={light} opacity=".3"/></> : <>
      <path className="sl-night" transform={`rotate(${turn} ${x} ${y})`} d={`M${x} ${y - r}A${r} ${r} 0 0 1 ${x} ${y + r}${place.half ? "Z" : `A${r * 1.18} ${r * 1.18} 0 0 0 ${x} ${y - r}Z`}`} {...lit}/><circle className="sl-day" cx={x} cy={y} r={r} {...lit}/></>}
    <path d={far} fill={ink("far")}/><path d={near} fill={ink("near")}/>
    <g fill={dark}>{MARKS[name]}<path d={GROUND}/>{FRONT[name]}<path d={wood}/></g>
    {name === "camp" && <><radialGradient id={`${id}f`}>{stops([[0, ink("fly"), 0.42], [1, ink("fly"), 0]])}</radialGradient><circle cx="662" cy="196" r="44" fill={url("f")} {...moves("flicker", 3.1)}/></>}
  </Canvas>;
}
