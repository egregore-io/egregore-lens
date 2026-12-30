import { Canvas, Glints, ink, kept, moves, ridge, six, Sky, star, starPaths, Stars, stops, third, times, trees, Water, type Star } from "./draw";
import { HORIZON, STAGES } from "./outlines";

const FIR = [-4, 14, 2, -1, -5, 11, 4, -2, -6, 11, 5, -2, -8, 12, 24, 0, -8, -12, 5, 2, -6, -11, 4, 2, -5, -11, 2, 1];
const SPRUCE = [-5, 15, 2, -1, -5, 10, 4, -2, -7, 13, 5, -3, -9, 14, 14, -3, 0, 6, 2, 0, 0, -6, 14, 3, -9, -14, 5, 3, -7, -13, 4, 2, -5, -10, 2, 1];
const lit = ink("lit"), dark = ink("ink");

export type Stage = keyof typeof STAGES;
export const isStage = (name: string): name is Stage => Object.hasOwn(STAGES, name);
const stageOutlines = kept((name: Stage) => {
  const of: { clouds: string; stars: string; ridges: string[]; water?: string; trees?: string } = STAGES[name];
  return {
    sky: starPaths(six(of.stars).map(star)), clouds: six(of.clouds).map(([x, y, w]) => `M${x} ${y}q45 -7 ${w} 0`), water: six(of.water ?? "").map(([x, y, w]) => `M${x} ${y}h${w}`),
    hills: of.ridges.map((text) => ridge(text, -4, 8, 230)), wood: trees(six(of.trees ?? ""), SPRUCE),
  };
});

const Boat = ({ x, y, size, at }: { x: number; y: number; size: number; at: number }) => <g {...moves("sway", 8.6 + at * 0.9, 0, { r: ["1.6deg", "2.1deg", "-1.9deg"][at]!, x: ["6px", "2px", "-4px"][at]!, y: "1px", at: `${x}px ${y}px` })}>
  <g transform={`translate(${x} ${y}) scale(${size})`}><path fill={dark} d="M-57-13H53L39 0H-31ZM-1-110H2V-9H-1ZM5-99L47-20H5ZM-5-79L-42-20H-5Z"/><path fill={lit} d="M-4-76L-35-20H-4Z"/></g></g>;
const Mill = ({ x, y, size, at }: { x: number; y: number; size: number; at: number }) => <g fill={ink("mid")} transform={`translate(${x} ${y}) scale(${size})`}><path d="M-4 2l3-73h2L4 2z"/><circle cy="-73" r="5"/>
  <g {...moves("turn", 30 + at * 7, 0, { at: "0px -73px" })}>{[7, 127, 247].map((turn) => <path key={turn} transform={`rotate(${turn} 0 -73)`} d="M0-73L-5-95 0-133 2-94Z"/>)}</g></g>;

function Ground({ name }: { name: Stage }) {
  const { hills, water, wood } = stageOutlines(name), Hill = ({ at, of }: { at: number; of: string }) => <path d={hills[at]} fill={ink(of)}/>;
  const Lake = () => <><path fill={ink("mid")} d="M0 152h560v80H0Z"/><Water d={water} stroke={lit} opacity={0.6}/></>;
  switch (name) {
    case "snow": return <>
      <Hill at={0} of="far"/><path fill={ink("near")} d="M0 142l83 -44 24 11 69-54 65 45 27-15 46 30 79-48 43 43 34-25 90 47v90H0Z"/>
      <path fill={ink("snow")} d="M125 95l51-40 65 45-41-19 1 12-26-20-29 25 4-12zm232-6 36-22 43 43-31-19-7 4-6-16z"/>
      <Glints d={["M176 50l1 7 7 1-7 1-1 7-1-7-7-1 7-1z", "M205 69l1 6 6 1-6 1-1 6-1-6-6-1 6-1z", "M393 61l1 7 7 1-7 1-1 7-1-7-7-1 7-1z"]} fill={ink("star")} opacity={0.8}/><Hill at={1} of="mid"/><path d={wood} fill={dark}/>
    </>;
    case "boats": return <>
      <Hill at={0} of="far"/><Hill at={1} of="near"/><Lake/><Boat x={329} y={164} size={1} at={0}/><Boat x={186} y={156} size={0.34} at={1}/><Boat x={407} y={156} size={0.55} at={2}/>
      <path fill={ink("bank")} d="M0 130l83 20 67 41H0zm560 0-66 15-69 40h135z"/><Hill at={2} of="ink"/>
    </>;
    case "mills": return <>
      <Hill at={0} of="far"/><Hill at={1} of="near"/><Mill x={267} y={155} size={0.68} at={0}/><Mill x={362} y={146} size={1} at={1}/><Mill x={444} y={163} size={0.5} at={2}/><Hill at={2} of="mid"/><Hill at={3} of="ink"/>
    </>;
    case "headland": return <>
      <Hill at={0} of="far"/><Hill at={1} of="near"/><Lake/><path fill={ink("bank")} d="M0 113l109 11 48-11 103 22 56 54H0Z"/><path fill={dark} d="M193 132l8-65h21l7 65zm4-68V45h27v19zm-4-21 18-15 18 15zm-5 22h45v5h-45z"/>
      <path fill={lit} d="M202 48h17v14h-17zM207 81h5v8h-5zM207 100h5v8h-5z"/><path d="M216 49L560 8v82L216 61z" fill={lit} opacity=".2" {...moves("sway", 13, 0, { r: "4deg", x: "0px", y: "0px", at: "211px 55px" })}/><Hill at={2} of="ink"/>
    </>;
  }
}

export function StagePicture({ name, id }: { name: Stage; id: string }) {
  const { sky, clouds } = stageOutlines(name), [x, y] = STAGES[name].moon as [number, number];
  return <Canvas view="0 0 560 222">
    <Sky id={id} width={560} height={222} night={[[0, ink("top")], [0.43, ink("sky")], [0.71, ink("low")], [1, ink("deep")]]} day={[[0, ink("top")], [0.36, ink("sky")], [0.66, ink("low")]]}/>
    <radialGradient id={`${id}h`}>{stops([[0, ink("halo"), 0.8], [1, ink("low"), 0]])}</radialGradient><circle cx={x} cy={y} r="157" fill={`url(#${id}h)`}/><Stars of={sky}/>
    {[0, 1, 2].map((at) => <path key={at} d={third(clouds, at).join("")} fill={ink("cloud")} opacity=".2" {...moves("drift", 21 + at * 5, 0, { x: "8px" })}/>)}
    <circle cx={x} cy={y} r="41" fill={lit}/><g fill="none" stroke={lit}><circle cx={x} cy={y} r="54" opacity=".35"/><path d="M-22 108Q241 0 586 78M-20 118Q371 -8 600 80" opacity=".27"/></g>
    <Glints d={["M94 63l1 -5 1 5 5 1 -5 1 -1 5 -1 -5 -5 -1Z", "M412 54l1 -5 1 5 5 1 -5 1 -1 5 -1 -5 -5 -1Z", "M240 36l1 -5 1 5 5 1 -5 1 -1 5 -1 -5 -5 -1Z"]} fill={lit}/><Ground name={name}/>
  </Canvas>;
}

const horizon = kept((_: "horizon") => ({ sky: starPaths(six(HORIZON.stars).map(star)), hills: HORIZON.ridges.map((text) => ridge(text, 0, 3, 450)), wood: trees(six(HORIZON.trees), FIR) }));
/** The large moon and the watchtower. `open` leaves out the star where a heading stands. */
export function HorizonPicture({ id, open }: { id: string; open: boolean }) {
  const { sky, hills, wood } = horizon("horizon"), star = ink("star");
  return <Canvas view="0 0 1050 440">
    <radialGradient id={`${id}s`} cx="65%" cy="62%" r="72%">{stops([[0, ink("low")], [0.22, ink("mid")], [0.56, ink("sky")], [1, ink("top")]])}</radialGradient>
    <linearGradient id={`${id}m`} x2="0" y2="1">{stops([[0, ink("moon")], [1, ink("dusk")]])}</linearGradient>
    <rect width="1050" height="440" fill={`url(#${id}s)`}/><Stars of={sky}/>
    <Glints d={[...(open ? [] : ["M410 72l2 9 9 2-9 2-2 9-2-9-9-2 9-2z"]), "M829 128l1 6 6 1-6 1-1 6-1-6-6-1 6-1z"]} fill={star}/>
    <g stroke={star} fill="none" opacity=".25"><circle cx="677" cy="213" r="159" strokeDasharray="2 7"/><circle cx="677" cy="213" r="124"/><path d="M400 264Q673 -34 1020 129"/></g>
    <circle className="sl-night" cx="780" cy="95" r="4" fill={star}/><circle cx="677" cy="213" r="97" fill={`url(#${id}m)`}/>
    {hills.map((d, at) => <path key={at} d={d} fill={ink(`hill${at}`)}/>)}<path d={wood} fill={dark}/>
    <path fill={dark} d="M821 367L845 271H855L883 360H874L850 285L831 364ZM831 259H870V280H831ZM819 260L850 240L881 260ZM849 240V212H852V240ZM823 279H878V284H823Z"/><path d="M837 305L869 337M863 305L833 337" stroke={dark} strokeWidth="5"/>
    <path fill={ink("window")} d="M836 262H843V271H836ZM846 262H854V271H846ZM857 262H865V271H857Z"/>
    <radialGradient id={`${id}l`}>{stops([[0, ink("fly"), 0.6], [0.35, ink("fly"), 0.25], [1, ink("fly"), 0]])}</radialGradient><circle cx="850" cy="211" r="40" fill={`url(#${id}l)`} {...moves("flicker", 7)}/>
    <circle cx="850" cy="211" r="3" fill={star}/><g fill="none" stroke={star} {...moves("breathe", 7, 0, { at: "850px 211px" })}><circle cx="850" cy="211" r="10" opacity=".6"/><circle cx="850" cy="211" r="17" opacity=".33"/></g>
  </Canvas>;
}

const openSky = kept((_: "sky") => {
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  return {
    sky: starPaths(times(150, (): Star => [Math.round(next() * 1384), Math.round(next() * 560), 0.5 + next() * 1.2, 0.25 + next() * 0.6])),
    hills: ([[690, 26, 1], [738, 24, 3], [786, 20, 5]] as const).map(([y, high, turn]) =>
      `M0 860${times(100, (at) => at * 14).map((x) => `L${x} ${Math.round(y + high * Math.sin(x / 130 + turn) + high * 0.5 * Math.sin(x / 47 + turn * 2) + high * 0.16 * Math.sin(x / 15))}`).join("")}V860Z`),
  };
});
/** Sky and hills only: the page puts its own round body and those around it on top. */
export function OpenSkyPicture({ id }: { id: string }) {
  const { sky, hills } = openSky("sky");
  return <Canvas view="0 0 1384 820">
    <linearGradient id={`${id}s`} x2="0" y2="1">{stops([[0, ink("top")], [0.45, ink("sky")], [0.8, ink("low")]])}</linearGradient>
    <rect width="1384" height="820" fill={`url(#${id}s)`}/><Stars of={sky}/>{hills.map((d, at) => <path key={at} d={d} fill={ink(`hill${at}`)}/>)}
  </Canvas>;
}
/** The moon alone. It fills its square, and the corners stay clear. */
export const MoonPicture = ({ id }: { id: string }) => <svg viewBox="0 0 100 100" aria-hidden="true">
  <linearGradient id={`${id}m`} x2="0" y2="1">{stops([[0, ink("moon")], [1, ink("dusk")]])}</linearGradient><circle cx="50" cy="50" r="50" fill={`url(#${id}m)`}/>
</svg>;
