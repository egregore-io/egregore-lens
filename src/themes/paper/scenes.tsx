import { useId, type ReactNode } from "react";
import { At, Balloon, Bit, Boat, Cloud, Crane, Disc, Frames, Hill, House, Lines, Move, Pines, Shade, Sheet, Street, Wave, amber, basket, blue, chance, coral, cream, hill, lamp, mound } from "./shapes";

/** `v` changes what lies around the subject. 0 is the plain form. */
export type Scene = (of: { v: number }) => ReactNode;
/** The ground and the sky around a subject on the right. Lamp or sun, clouds and hills differ with each scene. */
function Land({ v, disc: [x, y, r], clouds = [], hills }: { v: number; disc: readonly [number, number, number]; clouds?: readonly (readonly [number, number, number])[]; hills: readonly (readonly [number, number, number, number])[] }) {
  const q = chance(v), off = (by: number) => v ? (q() - .5) * by : 0;
  return <><Disc x={x + off(260)} y={y + off(60)} r={r * (1 + off(.5))} />{clouds.map(([cx, cy, s], i) => <Cloud key={i} x={cx + off(170)} y={cy + off(40)} s={s} i={i + 1} />)}
    {hills.map(([i, seed, hy, a]) => <Hill key={i} i={i} seed={seed + v % 97} y={hy} a={a} />)}</>;
}
const Birds = ({ d = "M250 120q14-14 24 0q12-13 25 1M310 92q10-10 18 0q9-9 18 1M200 82q8-8 14 0q8-8 15 1" }: { d?: string }) => <Move way="drift" t={14} late={5}><Lines d={d} w={2.4} o={.55} /></Move>;
const Mound = ({ x, y, w, i }: { x: number; y: number; w: number; i: number }) => <Sheet d={mound(x, y, w)} fill={hill(i)} />;

/* ---- The six covers ---- */
const valley: Scene = () => <><Disc x={650} y={150} r={64} /><Cloud x={410} y={116} s={.8} i={1} /><Cloud x={800} y={96} s={.6} i={2} /><Hill i={0} seed={4} y={262} a={60} /><Hill i={1} seed={8} y={300} a={44} />
  <House x={540} y={320} s={.62} roof={coral} door={blue} /><House x={596} y={326} s={.5} roof={blue} door={coral} /><Hill i={2} seed={13} y={346} a={34} />
  <Pines at={[[300, 350, .62], [352, 362, .46], [748, 352, .58]]} fill={hill(3)} /><Hill i={3} seed={17} y={392} a={26} /><Frames /></>;
const harbour: Scene = () => <><Disc x={730} y={262} r={128} /><Cloud x={270} y={104} s={1} i={1} /><Cloud x={500} y={70} s={.6} i={2} />
  <Wave i={0} y={266} /><Boat x={500} y={276} s={1.15} /><Wave i={1} y={310} /><Wave i={2} y={354} /><Wave i={3} y={398} /></>;
const cranes: Scene = () => <><Disc x={985} y={330} r={150} /><Hill i={0} seed={6} y={350} a={50} /><Hill i={1} seed={9} y={396} a={34} /><Crane x={560} y={170} s={1.25} i={1} /><Crane x={320} y={250} s={.72} i={2} fill={amber} />
  <Crane x={820} y={250} s={.8} i={3} fill={coral} /><Crane x={930} y={120} s={.5} i={4} /><Crane x={130} y={130} s={.5} i={5} fill={blue} /></>;
const wood: Scene = () => <><Disc x={525} y={262} r={176} /><Hill i={0} seed={3} y={320} a={40} /><Pines at={[150, 280, 390, 680, 790, 920].map((x, i) => [x, 330 + i % 2 * 14, .9] as const)} fill={hill(1)} /><Hill i={1} seed={7} y={372} a={20} />
  <Pines at={[70, 220, 850, 1000].map((x, i) => [x, 372 + i % 2 * 10, 1.35] as const)} fill={hill(2)} late={3} /><Hill i={2} seed={5} y={404} a={18} /><Pines at={[[-10, 420, 2.1], [1060, 420, 2.1]]} fill={hill(3)} late={6} /><Hill i={3} seed={12} y={428} a={10} /></>;
const city: Scene = () => <><Disc x={150} y={86} r={30} /><Cloud x={300} y={92} s={.8} i={1} /><Cloud x={540} y={120} s={.55} i={2} /><Street i={0} y={360} seed={31} /><Street i={1} y={410} seed={57} /><Street i={2} y={452} seed={83} /></>;
const balloons: Scene = () => <><Cloud x={820} y={90} s={1} i={2} /><Hill i={0} seed={5} y={346} a={46} /><Hill i={1} seed={9} y={392} a={30} /><Balloon x={560} y={190} s={1.35} i={1} /><Balloon x={310} y={250} s={.62} i={2} a={blue} b={cream} />
  <Balloon x={840} y={270} s={.72} i={3} a={amber} b={coral} /><Cloud x={690} y={350} s={1.1} i={3} loose /><Cloud x={420} y={400} s={.9} i={4} loose /></>;
export const COVERS: readonly Scene[] = [valley, harbour, cranes, wood, city, balloons];

/* ---- Kinds of pages ---- */
/** A way over the hills to a flag. */
const trail: Scene = ({ v }) => <><Land v={v} disc={[470, 140, 44]} clouds={[[330, 100, .7], [900, 84, .8]]} hills={[[0, 4, 290, 50]]} />
  <Pines at={[[560, 318, .5], [600, 326, .62], [905, 322, .6]]} fill={hill(1)} /><Mound x={730} y={196} w={400} i={1} />
  <Flag x={730} y={200} s={1} /><Bit d={TRAIL} fill={cream} /><Hill i={2} seed={13 + v % 7} y={402} a={24} /><Pines at={[[930, 392, .9], [990, 400, .7]]} fill={hill(3)} late={3} /></>;
const TRAIL = "M572 520C590 428 852 430 838 372C828 330 650 354 654 304C658 266 736 262 727 200H733C750 270 688 276 690 304C692 330 892 312 900 372C908 440 700 440 716 520Z";
const Flag = ({ x, y, s, fill = coral }: { x: number; y: number; s: number; fill?: string }) => <At x={x} y={y} s={s}><Bit s={s} d="M-2.500 4V-92H2.500V4Z" fill={cream} /><At x={2} y={-90}><Move way="flap" t={4}><Bit s={s} d="M0 0L58 14L42 24L56 40L0 38Z" fill={fill} /><Shade d="M0 24L42 24L56 40L0 38Z" /></Move></At></At>;
/** A crane that builds a tower. */
const site: Scene = ({ v }) => <><Land v={v} disc={[850, 214, 86]} clouds={[[360, 110, .8]]} hills={[[0, 6, 330, 34]]} /><At x={-66} y={0}><Mast /><Tower /></At><Hill i={2} seed={9 + v % 7} y={398} a={16} /><Pines at={[[400, 396, .7], [840, 398, .8]]} fill={hill(3)} /></>;
const zig = (from: number, to: number, step: number, a: number, b: number, upright: boolean) => { let d = ""; for (let k = from, i = 0; k <= to; k += step, i++) { const o = i % 2 ? a : b; d += `${i ? "L" : "M"}${upright ? `${o} ${k}` : `${k} ${o}`}`; } return d; };
const Mast = () => <At x={760} y={430}><Bit d="M-14 0V-300H14V0H8V-294H-8V0ZM-104-300H-60V-262H-104Z" fill={amber} />
  <Bit d="M-104-306H190V-300L14-292H-104ZM-4-350H4L190-306H176L0-340L-90-306H-102Z" fill={amber} /><Lines d={zig(-290, 0, 20, -11, 11, true)} color={amber} w={3.5} o={1} />
  <Bit d="M16-290H44V-262H16Z" fill={coral} /><At x={-1} y={0}><path d="M22-284h16v12H22Z" fill={lamp} /></At>
  <At x={138} y={-300}><Move way="hang" t={6}><Lines d="M0 0V96M0 96L-24 116M0 96L24 116" w={1.8} o={.8} /><Bit d="M-30 116H30V140H-30Z" fill={blue} /><Shade d="M0 116H30V140H0Z" /></Move></At></At>;
const Tower = () => <At x={600} y={430}><Bit d="M-66 0V-150H66V0Z" fill={hill(1)}><path d="M-66 0V-150H66V0Z" fill="none" className="paper-cut" /></Bit>
  <path d="M-50-134h18v24h-18ZM-9-134h18v24H-9ZM32-134h18v24H32ZM-50-90h18v24h-18ZM32-90h18v24H32Z" fill={lamp} /><Shade d="M-9-90H9v24H-9ZM-50-46h18v24h-18ZM-9-46H9v24H-9Z" o={.25} />
  <Bit d="M-66-150V-212H-60V-184H-3V-212H3V-184H60V-212H66V-150H60V-178H3V-150H-3V-178H-60V-150Z" fill={cream} /></At>;
/** A tent with a lamp in it. */
const camp: Scene = ({ v }) => <><Land v={v} disc={[820, 96, 34]} clouds={[[380, 100, .9]]} hills={[[0, 11, 270, 46], [1, 3, 322, 26]]} /><Pines at={[[480, 336, .8], [536, 346, 1.05], [844, 340, 1.15], [910, 348, .85]]} fill={hill(2)} />
  <At x={672} y={392} s={1.1}><Lines d="M0-132L-150 0M52-124L178-4" w={1.4} o={.7} /><Bit d="M0-134L52-126L150 0H-108Z" fill={coral}><path d="M0-134L52-126L150 0H108Z" opacity=".2" /><path d="M0-128L46 0H-40Z" fill={lamp} /><path d="M0-128L-40 0H-62Z" fill={cream} /><path d="M0-128L46 0H66Z" fill={cream} /><path d="M0-128L46 0H66Z" opacity=".12" /></Bit></At>
  <Hill i={3} seed={17 + v % 7} y={412} a={14} /></>;
/** A weather cock on a roof. */
const vane: Scene = ({ v }) => <><Land v={v} disc={[850, 300, 104]} clouds={[[420, 92, .9], [905, 80, .65]]} hills={[[0, 6, 338, 40], [1, 9, 384, 24]]} /><Birds />
  <Bit d="M752 400V316H744V304H796V316H788V400Z" fill={blue} /><Sheet d="M690 306L960 520H420Z" fill={hill(2)} /><Lines d="M664 346H716M632 374H748M596 402H784" color="var(--paper-edge)" w={1.6} o={1} />
  <At x={690} y={310}><Bit d="M-3 4V-150H3V4ZM-62-66L-50-74V-69H50V-74L62-66L50-58V-63H-50V-58Z" fill={cream} /><Bit d="M-9-24a9 9 0 1 1 18 0a9 9 0 1 1-18 0Z" fill={amber} />
    <At x={0} y={-146}><Move way="veer" t={8}><Bit d={COCK} fill={coral}><path d="M-30-22C-10-34 20-30 26-46C32-16 8 2-18-6Z" fill={amber} /></Bit><Bit d="M50-96C46-106 54-110 57-103C59-112 68-111 67-103C74-108 80-101 74-94L62-88ZM82-82L96-77L81-73Z" fill={amber} /></Move></At></At></>;
const COCK = "M-6 4L-8-8C-34-8-52-20-58-40C-66-34-76-32-86-36C-78-42-76-48-76-56C-84-54-92-58-96-66C-86-66-82-72-80-80C-66-78-52-68-44-52C-28-44-4-44 14-56C32-68 40-82 48-92C58-102 78-98 82-82C82-72 76-68 70-66C72-40 52-14 8-8L6 4Z";
/** Shelves full of books under a lamp. */
const shelves: Scene = ({ v }) => { const boards = [148, 268, 388]; return <>{boards.map((y, row) => <Shelf key={y} y={y} from={[560, 480, 610][row]!} seed={row * 7 + 2 + v % 89} />)}
  <At x={440} y={-60}><Move way="hang" t={9}><Lines d="M0 0V120" w={1.6} o={.6} /><Disc x={0} y={162} r={20} /><Bit d="M-14 118H14L48 160H-48Z" fill={coral} /><Shade d="M0 118H14L48 160H0Z" /></Move></At></>; };
function Shelf({ y, from, seed }: { y: number; from: number; seed: number }) {
  const q = chance(seed), papers = [coral, amber, blue, cream, hill(2)], books = papers.map(() => "");
  let all = "", bands = "", was = 0;
  for (let x = from; x < 1040;) {
    const w = Math.round(15 + q() * 20), h = Math.round(58 + q() * 36), which = (was + 1 + Math.floor(q() * 4)) % 5, one = `M${x} ${y}V${y - h}h${w}V${y}Z`;
    books[was = which] += one; all += one; bands += `M${x} ${y - h + 12}h${w}v4h${-w}ZM${x} ${y - 16}h${w}v3h${-w}Z`;
    x += w + (q() > .86 ? 34 : 1);
  }
  const lying = `M${from - 96} ${y}v-14h78v14ZM${from - 88} ${y - 14}v-12h64v12Z`;
  return <><Sheet d={`M-460 ${y}H1110V${y + 16}H-460Z`} fill={hill(1)} /><Bit d={all}>{books.map((d, i) => <path key={i} d={d} fill={papers[i]} className="paper-cut" />)}<Shade d={bands} o={.16} /></Bit><Bit d={lying} fill={blue} /><path d={lying} fill="none" className="paper-cut" /></>;
}
/** A cloud that lets its drops hang, over a house. */
const rain: Scene = ({ v }) => <><Hill i={0} seed={8 + v % 97} y={340} a={36} /><Cloud x={420} y={84} s={.8} i={2} /><Drops /><Cloud x={890} y={104} s={1.1} i={3} fill={hill(2)} /><Cloud x={690} y={128} s={1.9} i={1} fill={hill(1)} />
  <Hill i={1} seed={3 + v % 7} y={392} a={18} /><House x={712} y={398} s={.95} roof={coral} door={blue} /><Hill i={3} seed={12} y={420} a={12} /></>;
const Drops = () => <>{[0, 1].map((row) => { const at = Array.from({ length: 6 }, (_, k) => [560 + k * 58 + row * 26, 236 + (k * 53 + row * 37) % 84] as const); return <At key={row} x={0} y={150}><Move way="lean" t={6 + row * 2} late={row * 3}>
  <Lines d={at.map(([x, y]) => `M${x} 0V${y - 168}`).join("")} /><Bit d={at.map(([x, y]) => `M${x} ${y - 172}c7 14 13 20 13 29a13 13 0 0 1-26 0c0-9 6-15 13-29Z`).join("")} fill={row ? blue : "var(--paper-sea-0)"} /></Move></At>; })}</>;
/** A post with a sign for each way. */
const signpost: Scene = ({ v }) => <><Land v={v} disc={[530, 236, 78]} clouds={[[400, 86, .7], [880, 96, .9]]} hills={[[0, 13, 312, 44], [1, 5, 360, 30]]} /><Pines at={[[880, 356, .7], [930, 366, .9]]} fill={hill(2)} /><Mound x={690} y={366} w={420} i={2} />
  <At x={690} y={386} s={1.15}><Bit s={1.15} d="M-6 0V-232L0-240L6-232V0Z" fill={basket} /><At x={0} y={-196}><Move way="veer" t={11}><Sign d="M-26-22H92L116 0L92 22H-26Z" fill={coral} fold="M-26 0H116L92 22H-26Z" /></Move></At>
    <Sign d="M26-140H-88L-112-118L-88-96H26Z" fill={blue} fold="M26-118H-112L-88-96H26Z" /><Sign d="M-20-80H66L84-62L66-44H-20Z" fill={amber} fold="M-20-62H84L66-44H-20Z" /></At></>;
const Sign = ({ d, fill, fold }: { d: string; fill: string; fold: string }) => <><Bit d={d}><path d={d} fill={fill} className="paper-cut" /></Bit><Shade d={fold} o={.08} /></>;

/* ---- Stages ---- */
/** Boats at the jetty that have not left yet. */
const moored: Scene = ({ v }) => <><Disc x={860 - v % 5 * 30} y={104} r={40} /><Cloud x={420} y={90} s={.8} i={1} /><Hill i={1} seed={4 + v % 97} y={262} a={26} /><Wave i={0} y={290} /><Boat x={860} y={292} s={.5} hull={blue} late={4} /><Boat x={700} y={296} s={.62} hull={amber} late={2} /><Boat x={540} y={300} s={.5} />
  <Bit d="M440 330H1110V342H1064V440H1052V342H904V440H892V342H744V440H732V342H584V440H572V342H440Z" fill={basket} /><Wave i={2} y={384} /><Wave i={3} y={420} /></>;
/** A folded plane before it flies. */
const plane: Scene = ({ v }) => <><Land v={v} disc={[880, 330, 90]} clouds={[[470, 84, .7], [930, 110, .8]]} hills={[[0, 5, 350, 40], [1, 8, 396, 22]]} />
  <Lines d="M300 330C380 390 470 372 486 320C500 270 430 262 436 312C444 366 540 330 590 276" w={2.4} o={.6} /><At x={700} y={210} s={1.5}><Move way="drift" t={9}><Bit d="M-92 24L112-62L16 58L-20 34L-34 66L-46 28Z" fill="var(--paper-sail)"><path d="M112-62L-34 66L-46 28Z" fill="var(--paper-sail-far)" /><path d="M112-62L-20 34L-34 66Z" fill={coral} /></Bit><path d="M-92 24L112-62L16 58L-20 34L112-62L-46 28Z" fill="none" className="paper-cut" /></Move></At></>;
/** A windmill at work. */
const mill: Scene = ({ v }) => <><Land v={v} disc={[500, 220, 60]} clouds={[[350, 90, .8], [930, 90, .8]]} hills={[[0, 11, 322, 46]]} /><Mound x={740} y={326} w={460} i={1} /><House x={842} y={344} s={.6} roof={blue} door={coral} />
  <At x={730} y={344}><Bit d="M-46 0L-28-150H28L46 0Z" fill={cream}><path d="M0-150H28L46 0H0Z" opacity=".1" /></Bit><path d="M-10 0V-34a10 10 0 0 1 20 0V0ZM-8-112H8V-92H-8Z" fill={lamp} /><Bit d="M-36-148C-34-186 34-186 36-148Z" fill={coral} />
    <At x={0} y={-160}><g transform="rotate(20)"><Move way="turn" t={13}><Bit d={SAILS} fill={cream} /><path d="M4-26H24V-118H4ZM26 4V24H118V4ZM-4 26H-24V118H-4ZM-26-4V-24H-118V-4Z" fill={coral} /><path d="M4-49H24M4-72H24M4-95H24M49 4V24M72 4V24M95 4V24M-4 49H-24M-4 72H-24M-4 95H-24M-49-4V-24M-72-4V-24M-95-4V-24" className="paper-cut" /></Move></g><Bit d="M-8 0a8 8 0 1 1 16 0a8 8 0 1 1-16 0Z" fill={amber} /></At></At>
  <Hill i={2} seed={13 + v % 7} y={404} a={16} /></>;
const SAILS = "M-3-124H3V-3H124V3H3V124H-3V3H-124V-3H-3Z";
/** A lighthouse that looks over the water. */
const lighthouse: Scene = ({ v }) => <><Disc x={530 + v % 7 * 12} y={296} r={64} /><Cloud x={500} y={60} s={.6} i={2} /><Cloud x={930} y={110} s={.9} i={1} /><Wave i={0} y={318} />
  <At x={760} y={132}><Move way="beam" t={10}><Ray /></Move></At>
  <Sheet d="M560 520C590 372 660 352 700 342H824C870 356 930 380 980 520Z" fill={hill(2)} />
  <At x={760} y={350}><Bit d="M-44 0L-28-186H28L44 0Z" fill={cream}><path d="M-41-38L-36-90H36L41-38ZM-31-142L-28-186H28L31-142Z" fill={coral} /><Shade d="M8-186H28L44 0H8Z" o={.12} /></Bit><Bit d="M-38-186H38V-196H-38Z" fill={basket} /><Bit d="M-20-196V-240H20V-196Z" fill={lamp} /><Lines d="M-7-196V-240M7-196V-240" w={2} o={.5} /><Bit d="M-28-238L0-268L28-238Z" fill={coral} /><path d="M-9 0V-24a9 9 0 0 1 18 0V0Z" fill={hill(3)} /></At>
  <House x={850} y={368} s={.55} roof={blue} door={coral} /><Wave i={2} y={376} /><Wave i={3} y={414} /></>;
const Ray = () => { const id = useId(); return <><linearGradient id={id} x1="1" x2="0" y1="0" y2="0"><stop stopColor={lamp} stopOpacity=".55" /><stop offset="1" stopColor={lamp} stopOpacity="0" /></linearGradient><path d="M0-8L-640-100V80L0 8Z" fill={`url(#${id})`} /></>; };
/** The flag on the highest top. */
const summit: Scene = ({ v }) => <><Disc x={720} y={170 - v % 4 * 14} r={132} /><Cloud x={400} y={90} s={.8} i={1} /><Sheet d="M250 520L450 270L520 340L590 262L800 520Z" fill={hill(0)} /><Sheet d="M700 520L930 214L1160 520Z" fill={hill(1)} /><Bit d="M930 214L970 268L944 258L924 280L906 260L890 268Z" fill={cream} />
  <Flag x={720} y={142} s={.92} fill={blue} /><Sheet d="M430 520L720 136L1010 520Z" fill={hill(2)} /><Shade d="M720 136L1010 520H760L700 380L752 280Z" o={.16} /><Bit d="M720 136L776 210L742 196L716 226L690 200L664 210Z" fill={cream} /><Shade d="M720 136L776 210L742 196L716 226L728 180Z" />
  <Cloud x={560} y={330} s={.9} i={2} loose /><Cloud x={880} y={356} s={1.1} i={3} loose /><Hill i={3} seed={17 + v % 7} y={414} a={16} /></>;
/** A bridge with a piece missing. */
const gap: Scene = ({ v }) => <><Land v={v} disc={[700, 150, 46]} clouds={[[430, 90, .8], [920, 80, .7]]} hills={[[0, 4, 330, 40]]} /><Wave i={2} y={404} />
  <At x={560} y={262}><Move way="hang" t={6}><Bit d="M-16-4H50V6H-16ZM56 0L88 14L84 24L52 10ZM92 20L112 48L104 54L84 26Z" fill={basket} /><Lines d="M-16-46C20-30 60-8 112 40M10-4V-36M44 0V-20" w={2.4} o={.8} /></Move></At>
  <At x={850} y={262}><Move way="hang" t={7} late={2}><Bit d="M16-4H-40V6H16ZM-46 0L-74 20L-68 28L-40 10Z" fill={basket} /><Lines d="M16-46C-20-30-50-8-74 26M-12-4V-34" w={2.4} o={.8} /></Move></At>
  <Sheet d="M-460 520V292L300 284L420 262H556L540 330L566 400L548 520Z" fill={hill(2)} /><Sheet d="M1110 520V268L980 262H846L866 340L842 410L858 520Z" fill={hill(2)} />
  <At x={496} y={264}><Bit d="M-46 0V-64H-38V0ZM38 0V-64H46V0Z" fill={basket} /><Bit d="M-60-64H60V-38H-60Z" fill={cream}><path d="M-60-64H-40L-56-38H-60ZM-16-64H8L-8-38H-32ZM32-64H56L40-38H16Z" fill={coral} /></Bit></At>
  <Pines at={[[930, 250, .7], [985, 256, .95]]} fill={hill(3)} /><Wave i={3} y={426} /></>;

/* ---- Peeks ---- */
/** Two tags on threads. */
const tags: Scene = ({ v }) => <><Land v={v} disc={[880, 320, 84]} clouds={[[380, 90, .8]]} hills={[[0, 13, 350, 36], [1, 5, 392, 20]]} /><Tag x={840} y={104} s={.8} fill={blue} t={11} /><Tag x={680} y={120} s={1.2} fill={coral} t={9} /></>;
const TAG = "M-40-20L-22-40H22L40-20V74a10 10 0 0 0 0 20V150H-40V94a10 10 0 0 0 0-20Z";
const Tag = ({ x, y, s, fill, t }: { x: number; y: number; s: number; fill: string; t: number }) => <At x={x} y={-60}><Move way="hang" t={t} late={t}><Lines d={`M0 0V${y + 60 - 24 * s}`} w={1.6} o={.7} /><At x={0} y={y + 60} s={s}><Bit s={s} d={TAG}><path d={TAG} fill={fill} className="paper-cut" /></Bit><path d="M-7-22a7 7 0 1 1 14 0a7 7 0 1 1-14 0Z" fill={hill(3)} opacity=".5" />
  <path d="M-26 6H26V14H-26ZM-26 26H12V32H-26ZM-26 42H20V48H-26Z" fill={cream} /><path d="M-28 84H28" fill="none" stroke={cream} strokeWidth="2" strokeDasharray="5 5" /><path d="M-24 106h20v20h-20Z" fill={cream} /></At></Move></At>;
/** Two doors: one is lit. */
const doors: Scene = ({ v }) => <><Disc x={640} y={300} r={70} /><Hill i={0} seed={4 + v % 97} y={350} a={24} /><Sheet hole d="M-460-300H1110V520H-460ZM570 400V210a70 70 0 0 1 140 0V400ZM780 400V210a70 70 0 0 1 140 0V400Z" fill="var(--paper-frame-0)" />
  <Bit d="M780 400V210a70 70 0 0 1 140 0V400Z" fill={blue}><path d="M850 140a70 70 0 0 1 70 70V400H850Z" opacity=".12" /><path d="M800 230H838V300H800ZM862 230H900V300H862ZM800 316H838V384H800ZM862 316H900V384H862Z" fill="none" className="paper-cut" /></Bit><Bit d="M836 306a6 6 0 1 1 12 0a6 6 0 1 1-12 0Z" fill={amber} />
  <Bit d="M570 400V210C566 190 552 172 536 164V428Z" fill={coral} /><Bit d="M740 214h10v-26h-10ZM734 190h22l-5-22h-12Z" fill={amber} /><Sheet d="M-460 400H1110V520H-460Z" fill={hill(2)} /><path d="M570 400H710L744 440H470Z" fill={lamp} opacity=".35" /></>;
/** One bird before the lamp, others far off. */
const bird: Scene = ({ v }) => <><Disc x={690} y={200} r={128} /><Hill i={0} seed={6 + v % 97} y={372} a={40} /><Hill i={2} seed={9 + v % 7} y={412} a={16} /><Birds /><Crane x={690} y={226} s={1.55} i={1} /><Crane x={930} y={150} s={.5} i={2} fill={amber} /></>;
/** Birds on the wires. */
const wires: Scene = ({ v }) => <><Land v={v} disc={[560, 330, 100]} clouds={[[360, 84, .7]]} hills={[[0, 8, 360, 40], [2, 5, 408, 18]]} /><Bit d="M876 440V60H888V440ZM826 96H938V106H826ZM826 156H938V166H826Z" fill={basket} />
  <Lines d="M-460 60C100 190 500 200 834 96C940 130 1010 130 1110 110M-460 120C100 250 500 260 834 156C940 190 1010 190 1110 170" w={2.4} o={.75} />
  {([[490, 161, coral, 1], [610, 147, amber, 1], [728, 126, blue, -1], [560, 213, cream, 1], [690, 194, coral, -1]] as const).map(([x, y, fill, way], i) => <At key={x} x={x} y={y}><g transform={`scale(${way} 1)`}><Move way="flap" t={4 + i} late={i * 3}><Bit d={PERCHED} fill={fill} /><path d="M-22-14C-8-22 6-20 12-12C2-2-10-2-22-14Z" opacity=".16" /></Move></g></At>)}</>;
const PERCHED = "M-52-2L-24-18C-14-32 0-38 8-40C12-52 30-52 32-40L42-36L32-32C32-12 14 0-4 0C-14 0-22-4-28-8Z";
/** Sheets on a line. */
const sheets: Scene = ({ v }) => <><Land v={v} disc={[470, 130, 36]} clouds={[]} hills={[[0, 11, 344, 40], [1, 3, 392, 22]]} /><Lines d="M-460-20C200 130 760 130 1110 40" w={2.4} o={.8} />
  {([[570, 100, 1.1, coral, 0], [732, 98, 1.3, blue, 1], [900, 80, 1, amber, 2]] as const).map(([x, y, s, fill, i]) => <At key={x} x={x} y={y} s={s}><Move way="hang" t={6 + i} late={i * 4}><Bit s={s} d="M-48-4H48V120L20 148H-48Z"><path d="M-48-4H48V120L20 148H-48Z" fill="var(--paper-sail)" className="paper-cut" /><path d="M48 120H20V148Z" fill="var(--paper-sail-far)" /><path d="M-34 18H34V52H-34Z" fill={fill} /><Shade d="M-34 66H34V72H-34ZM-34 82H22V88H-34ZM-34 98H30V104H-34Z" o={.22} /></Bit>
    <Bit s={s} d="M-34-14H-26V8H-34ZM26-14H34V8H26Z" fill={basket} /></Move></At>)}</>;

/* ---- Behind a page ---- */
const sailing: Scene = ({ v }) => <><Disc x={850 - v % 5 * 26} y={256} r={128} /><Cloud x={330} y={96} s={1} i={1} /><Cloud x={640} y={40} s={.7} i={2} /><Wave i={0} y={266} /><Boat x={690} y={276} s={1.15} /><Wave i={1} y={310} /><Wave i={2} y={354} /><Wave i={3} y={398} /></>;
/** The one house where somebody is still up. */
const home: Scene = ({ v }) => <><Land v={v} disc={[880, 196, 104]} clouds={[[420, 80, .9], [660, 30, .6]]} hills={[[0, 6, 330, 50]]} /><Mound x={700} y={322} w={470} i={1} /><Pines at={[[560, 330, .8], [845, 330, 1.05], [900, 352, .8]]} fill={hill(2)} />
  <House x={700} y={342} s={1.9} roof={coral} door={blue} /><Hill i={2} seed={8 + v % 7} y={384} a={20} /><Hill i={3} seed={12} y={420} a={12} /></>;
const town: Scene = ({ v }) => <><Disc x={560} y={170} r={62} /><Cloud x={360} y={70} s={.9} i={1} /><Hill i={0} seed={4 + v % 97} y={330} a={40} /><Street i={0} y={384} seed={31 + v % 97} from={640} /><Street i={1} y={420} seed={57 + v % 97} from={560} /><Balloon x={760} y={60} s={.6} i={2} />
  <Hill i={2} seed={13} y={404} a={16} /><Hill i={3} seed={17} y={428} a={10} /></>;
const flock: Scene = ({ v }) => <><Disc x={930 - v % 6 * 30} y={320} r={150} /><Hill i={0} seed={6 + v % 97} y={350} a={50} /><Hill i={1} seed={9} y={396} a={34} /><Crane x={700} y={190} s={1.25} i={1} /><Crane x={520} y={70} s={.6} i={2} fill={blue} /><Crane x={880} y={80} s={.75} i={3} fill={coral} /><Crane x={860} y={290} s={.55} i={4} /><Crane x={540} y={270} s={.7} i={5} fill={amber} /></>;
/** Only sky and land: the page puts something of its own before it. */
export const hills: Scene = ({ v }) => <>{([[270, 60], [324, 46], [372, 34], [414, 20]] as const).map(([y, a], i) => <Hill key={i} i={i} seed={[4, 9, 13, 17][i]! + v % 97} y={y} a={a} />)}</>;
const festival: Scene = ({ v }) => <><Cloud x={400} y={60} s={1} i={2} /><Hill i={0} seed={5 + v % 97} y={346} a={46} /><Hill i={1} seed={9} y={392} a={30} /><Balloon x={720} y={170} s={1.35} i={1} /><Balloon x={540} y={250} s={.62} i={2} a={blue} b={cream} /><Balloon x={920} y={250} s={.72} i={3} a={amber} b={coral} /><Cloud x={840} y={370} s={1.1} i={3} loose /></>;

export const BY_NAME: Readonly<Record<string, Scene>> = {
  plans: trail, specs: site, briefs: camp, reports: vane, documents: shelves, rcas: rain, decisions: signpost,
  backlog: moored, todo: plane, in_progress: mill, in_review: lighthouse, done: summit, blocked: gap,
  ticket: tags, decision: doors, agent: bird, channel: wires, file: sheets,
  start: sailing, today: home, projects: town, guides: lighthouse, settings: mill,
};
/** What a name may bring, for a thread and for a page that changes with what is chosen. */
export const ANY: readonly Scene[] = [sailing, mill, flock, trail, lighthouse, camp, festival, home, signpost, summit, plane, town];
