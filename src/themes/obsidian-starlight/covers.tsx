import { box, Canvas, Glints, ink, kept, moves, Sky, starPaths, Stars, stops, times, toned, Water, type Star } from "./draw";

export const COVERS = ["observatory", "relay", "forest", "skyline", "sail", "peaks"] as const;
export type Cover = (typeof COVERS)[number];
const ORBS: Record<Cover, readonly [x: number, y: number, r: number]> = {
  observatory: [618, 176, 108], relay: [250, 112, 46], forest: [318, 112, 58], skyline: [576, 180, 129], sail: [404, 214, 104], peaks: [724, 96, 44],
};
const MASTS = [[144, 220], [357, 172], [543, 206], [702, 141], [859, 217]] as const;
const HOUSE = [[612, 66, 38], [560, 134, 31], [648, 142, 33], [528, 176, 26], [697, 187, 25]] as const;
const TOWER = "M539 370V154L563 141V110L590 96V64L596 54V96L623 110V141L646 154V370Z";

/** The outlines of a cover. The numbers follow one seed, so every cover always looks the same. */
const outlines = kept((name: Cover) => {
  let seed = 41 + 83 * COVERS.indexOf(name);
  const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
  const stars: Star[] = [], glints: string[] = [];
  for (let at = 0; at < 93; at++) {
    const x = Math.floor(next() * 900), y = Math.floor(next() * 200);
    if (at % 19 === 0) glints.push(`M${x} ${y - 7}l1.5 5.5 5.5 1.5-5.5 1.5-1.5 5.5-1.5-5.5-5.5-1.5 5.5-1.5z`);
    else stars.push([x, y, 0.45 + next() * 1.15, 0.25 + next() * 0.6]);
  }
  const hills = (y: number, high: number, turn = 0) => {
    let d = "";
    for (let x = -10; x <= 920; x += 5) {
      const v = high * (0.42 * Math.sin(x / 73 + turn) + 0.23 * Math.sin(x / 36 + turn) + 0.24 * Math.sin(x / 19 + turn) + 0.088 * Math.cos(x / 6) + next() * 0.14);
      d += `${d ? "L" : "M"}${x} ${Math.round(y + v)}`;
    }
    return `${d}V420H-10Z`;
  };
  const city = (y: number, high: number, lit: boolean) => {
    let houses = "", windows = "";
    for (let x = 0; x <= 910;) {
      const w = Math.floor(12 + next() * 35), h = Math.floor(high * (0.27 + next() * 0.72) * (0.5 + 0.6 * Math.sin(x / 175) ** 2)), top = y - h;
      houses += box(x, top, w, h + 150);
      if (next() > 0.5) houses += box(x + w * 0.2, top - 9, w * 0.52, 9);
      if (lit) for (let r = 0; r < h / 9; r++) for (let k = 0; k < w / 9; k++) if (next() > 0.78) windows += box(x + 2 + k * 8, top + 5 + r * 9, 3, 3);
      x += w - 1;
    }
    return { houses, windows };
  };
  const pine = (x: number, y: number, h: number) => {
    const by = (...shares: number[]) => shares.map((share) => +(h * share).toFixed(1));
    const [a, b, c, d, e, f, g] = by(0.19, 0.11, 0.31, 0.073, 0.1, 0.28, 0.045) as [number, number, number, number, number, number, number];
    return `M${x.toFixed(1)} ${y.toFixed(1)}h${-a}l${b} ${-c}h${-d}l${e} ${-f}h${-g}L${x.toFixed(1)} ${(y - h).toFixed(1)}l${e} ${+(h * 0.41).toFixed(1)}h${-g}l${e} ${f}h${-d}l${b} ${c}Z`;
  };
  const drawn = (() => {
    switch (name) {
      case "observatory": return { hills: [hills(246, 50, 3)], cities: [city(320, 93, false), city(389, 150, true)] };
      case "relay": return { hills: [hills(224, 58, 1.3), hills(277, 95, 4), hills(319, 63, 0.4), hills(348, 33, 2)] };
      case "forest": {
        const back = [hills(221, 72, 2), hills(247, 32, 1.7)];
        const water = times(98, () => box(233 + next() * 160, 255 + next() * 148, 6 + next() * 60, 1.6));
        const wood = times(55, () => { const x = next() * 900; return pine(x, 323 + x * 0.025, 48 + next() * 120 * Math.min(1, Math.abs(x - 580) / 210)); }).join("");
        return { hills: [...back, hills(335, 50, 1)], water, wood };
      }
      case "skyline": return { hills: [], cities: [city(284, 124, false), city(330, 176, true), city(391, 116, true)] };
      case "sail": return { hills: [hills(231, 43, 2)], water: times(145, () => box(900 * next(), 244 + next() * 147, 8 + 50 * next(), 1.7)) };
      case "peaks": return { hills: [hills(232, 75, 4), hills(295, 65), hills(298, 78)] };
    }
  })();
  return { sky: starPaths(stars), glints, cities: [], water: [], wood: "", ...drawn };
});

const City = ({ of, share }: { of: { houses: string; windows: string } | undefined; share: number }) => of ? <>
  <path d={of.houses} fill={toned(share)}/>{of.windows && <path d={of.windows} fill={ink("window")} opacity=".5"/>}
</> : null;

function Land({ name, lake }: { name: Cover; lake: string }) {
  const { hills, cities, water, wood } = outlines(name), ice = ink("ice"), light = ink("light"), lamp = ink("window");
  const Hill = ({ at, share }: { at: number; share: number }) => <path d={hills[at]} fill={toned(share)}/>;
  const [x, y] = ORBS[name];
  switch (name) {
    case "observatory": return <>
      <g fill="none" stroke={ice}><circle cx={x} cy={y} r="122" opacity=".38" strokeWidth="1.3"/><circle cx={x} cy={y} r="152" opacity=".14" strokeWidth="1.3"/>
        {times(5, (at) => <ellipse key={at} cx={x} cy={y} rx={174 + at * 9} ry={29 + at * 8} transform={`rotate(-22 ${x} ${y})`} strokeWidth={at === 1 ? 3 : 1} opacity={at === 1 ? 0.82 : 0.32}/>)}</g>
      <g fill={ice}><circle cx="777" cy="81" r="3.6" {...moves("twinkle", 5.2)}/><circle cx="448" cy="219" r="4"/><circle cx="448" cy="219" r="9" opacity=".28"/></g>
      <Hill at={0} share={56}/><City of={cities[0]} share={32}/><City of={cities[1]} share={14}/>
      <path d="M499 381L501 326H538V297H556V283H566V255A57 57 0 0 1 680 255V283H694V380Z" fill={toned(6)}/>
      <path d="M619 197h9v60h-9z" fill={toned(39)}/><path d="M557 260h132v6H557z" fill={toned(32)}/>
      <path d={times(5, (at) => box(577 + at * 21, 282, 11, 8)).join("")} fill={lamp} opacity=".85"/><path d="M496 323H539V296H553" fill="none" stroke={ice} opacity=".25" strokeWidth="1.5"/>
    </>;
    case "relay": return <>
      <circle cx={x} cy={y} r="57" fill="none" stroke={ice} opacity=".3" strokeWidth="1.3"/>
      <path d={times(8, (at) => `M-45 ${230 - at * 12}Q300 ${25 + at * 14} 515 ${150 + at * 7}T970 ${65 + at * 5}`).join("")} fill="none" stroke={light} opacity=".26" strokeWidth="1.5"/>
      <Hill at={0} share={65}/><Hill at={1} share={45}/>
      <path d="M144 220Q242 110 357 172Q450 88 543 206Q603 47 702 141Q790 115 859 217" fill="none" stroke={ice} opacity=".83" strokeWidth="2.5"/><Hill at={2} share={24}/>
      {MASTS.map(([u, v], at) => <path key={u} d={`M${u - 29} 378L${u} ${v}L${u + 29} 378L${u} ${v + 35}ZM${u - 2} ${v}h4V398h-4z`} fill={toned(at === 3 ? 6 : 18)}/>)}
      <g fill={ice}>{MASTS.map(([u, v]) => <circle key={u} cx={u} cy={v} r="5"/>)}</g>
      {MASTS.map(([u, v], at) => <g key={u} fill="none" stroke={ice} strokeWidth="1.3" {...moves("breathe", 6.5, 1 - at * 0.17, { at: `${u}px ${v}px` })}><circle cx={u} cy={v} r="12" opacity=".7"/><circle cx={u} cy={v} r="22" opacity=".35"/></g>)}
      <Hill at={3} share={9}/>
    </>;
    case "forest": return <>
      <Hill at={0} share={54}/><Hill at={1} share={38}/><path d="M0 254H910V419H0Z" fill={lake}/><Water d={water} fill={light} opacity={0.35}/>
      <path d={wood} fill={toned(19)}/><Hill at={2} share={9}/>
      {([[430, 300, 505, 322], [610, 316, 690, 302], [352, 318, 748, 320]] as const).map(([a, b, c, d], at) => <g key={a} fill={ink("fly")} {...moves("fly", 7 + at * 1.3, at * 0.29)}>
        <g opacity=".3"><circle cx={a} cy={b} r="6.5"/><circle cx={c} cy={d} r="6.5"/></g><circle cx={a} cy={b} r="2.5"/><circle cx={c} cy={d} r="2.5"/></g>)}
    </>;
    case "skyline": return <>
      <City of={cities[0]} share={59}/><City of={cities[1]} share={27}/><path d={TOWER} fill={toned(16)}/>
      <path d={times(17, (at) => box(564, 150 + at * 12, 56, 3)).join("")} fill={lamp} opacity=".52"/><City of={cities[2]} share={11}/>
    </>;
    case "sail": return <>
      <Hill at={0} share={45}/><path d="M0 243H910V418H0Z" fill={lake}/><Water d={water} fill={ice} opacity={0.28}/>
      <path d="M585 287L711 287L688 305H610Z M647 112L647 278H562Z M655 148L655 278H709Z" fill={toned(8)} {...moves("sway", 9, 0, { r: "1.6deg", x: "-7px", y: "1px", at: "648px 296px" })}/>
      <g fill="none" stroke={ink("bird")} strokeWidth="4" opacity=".63">{[[462, 113], [427, 78], [374, 123]].map(([u, v], at) => <path key={u} d={`M${u} ${v}q11 -3 22 9q8 -12 21 -9`} {...moves("sway", 11 + at * 1.4, 0, { r: "0deg", x: `${-9 - at * 2}px`, y: `${-5 + at}px` })}/>)}</g>
    </>;
    case "peaks": return <>
      <circle cx={x} cy={y} r="58" fill="none" stroke={ice} opacity=".3" strokeWidth="1.3"/><Hill at={0} share={53}/><Hill at={1} share={27}/>
      {HOUSE.map(([u, v, w]) => <g key={u}><path d={`M${u - w} 332V${v + 68}h-6L${u} ${v}L${u + w + 6} ${v + 68}h-6V332Z`} fill={toned(13)}/><path d={box(u - 4, v + 81, 9, 22)} fill={lamp}/></g>)}<Hill at={2} share={8}/>
    </>;
  }
}

export function CoverPicture({ name, id }: { name: Cover; id: string }) {
  const { sky, glints } = outlines(name), [x, y, r] = ORBS[name], url = (part: string) => `url(#${id}${part})`;
  return <Canvas view="0 0 900 400">
    <radialGradient id={`${id}g`}>{stops([[0, ink("light"), ink("glow")], [0.5, ink("second"), `calc(${ink("glow")} * .4)`], [1, ink("tint"), 0]])}</radialGradient>
    <linearGradient id={`${id}o`} x2="0" y2="1">{stops([[0, ink("ice")], [0.5, ink("moon")], [1, ink("dusk"), ink("orb")]])}</linearGradient>
    <linearGradient id={`${id}s`} x2="0" y2="1">{stops([[0, ink("ink"), 0], [0.5, ink("ink"), `calc(${ink("shade")} * .14)`], [1, ink("ink"), ink("shade")]])}</linearGradient>
    <linearGradient id={`${id}l`} x2="0" y2="1">{stops([[0, toned(55)], [1, toned(12)]])}</linearGradient>
    <Sky id={id} width={900} height={402} night={[[0, toned(17)], [0.333, toned(50)], [0.667, ink("low")], [1, ink("light")]]} day={[[0, ink("top")], [0.3, ink("sky")], [0.56, ink("second")]]}/>
    <circle cx={x} cy={y} r="355" fill={url("g")}/><Stars of={sky}/><Glints d={glints} fill={ink("ice")} opacity={0.72}/>
    <circle cx={x} cy={y} r={r} fill={url("o")}/><Land name={name} lake={url("l")}/><rect width="900" height="400" fill={url("s")}/>
  </Canvas>;
}
