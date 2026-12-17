import { memo } from "react";
import decoArt from "@/ui/design/projectDeco.svg";
import starlightArt from "./themeScreenStarlight.svg";

type Props = { id: string; swatches: readonly string[]; live?: boolean };

// The same illustrative project in every tile. Each external SVG is a separate
// image document so its gradient IDs cannot collide with a second preview.
export const ThemeScreen = memo(function ThemeScreen({ id, swatches, live }: Props) {
  const flat = id === "obsidian-void";
  const star = id === "obsidian-starlight";
  const prism = id === "obsidian-prism";
  const night = id === "obsidian-nocturne";
  const deco = id === "obsidian-deco";
  const wide = star || prism || deco;
  const [base, primary, secondary] = swatches;
  const background = live ? "var(--lens-bg-primary)" : base;
  // Artwork inks belong to the illustrated theme, independent of shell mode.
  const ink = live ? "var(--lens-text-primary)" : id === "paper" ? "#262526" : "#f3f3f3"; // lens-style-allow: theme preview ink
  const accent = live ? "var(--lens-accent)" : flat ? ink : (deco ? secondary : primary) ?? ink;
  const progressX = wide ? 492 : 431;
  const length = 668 - progressX;
  const [work, activity, agents] = flat ? [302, 199, 159] : night ? [206, 277, 177] : [238, 228, 194];

  function card(x: number, y: number, width: number, height: number) {
    if (flat) return <rect x={x} y={y} width={width} height={1} fillOpacity={0.17} />;
    return (
      <rect x={x} y={y} width={width} height={height} rx={night ? 3 : prism ? 18 : 10}
        fill={prism ? primary : ink} fillOpacity={prism ? 0.095 : 0.044}
        stroke={ink} strokeOpacity={0.1} />
    );
  }

  return (
    <svg aria-hidden="true" focusable="false" viewBox="0 0 720 422" width="100%" height="auto"
      style={{ verticalAlign: "middle", width: "100%", height: "auto" }}
      fontFamily={night ? "monospace" : "inherit"} fill={ink} fontSize={13} fontWeight={450}>
      <rect width={720} height={422} fill={background} />
      <text x={20} y={27} fontSize={14} fontWeight={600}>Projects / Lens</text>
      <rect x={223} y={8} width={90} height={29} rx={7} fillOpacity={0.1} />
      <text x={235} y={27} fontSize={14} fontWeight={600}>Overview</text>
      <text x={331} y={27} opacity={0.74}>Nerve Center　 Board　 Jobs　 Threads</text>
      <text x={680} y={29} fontSize={21}>+</text>
      <rect y={44} width={720} height={1} fillOpacity={0.12} />

      {card(18, 60, progressX - 30, 178)}
      {deco && <image href={decoArt + "#horizon"} x={232} y={58} width={255.3} height={179.4} />}
      {star && <image href={starlightArt} x={18} y={60} width={462} height={178} />}
      {prism && (
        <g transform="translate(364 146)" fill="none">
          {Array.from({ length: 16 }, (_, i) => (
            <ellipse key={i} rx={78} ry={36} transform={`rotate(${i * 11})`}
              stroke={i < 9 ? primary : secondary} opacity={0.6} />
          ))}
        </g>
      )}
      <text x={38} y={88} fontWeight={550} fill={accent}>{night ? "01 / REVIEW QUEUE" : "Lens"}</text>
      {wide ? (
        <text x={38} y={131} fontSize={38} fontWeight={600}>3 tickets<tspan x={38} y={168}>in review</tspan></text>
      ) : (
        <>
          <text x={38} y={136} fontSize={29} fontWeight={550}>3 tickets in review</text>
          <text x={38} y={164} fontSize={15} fontWeight={400} opacity={0.7}>Fix the Gateway timeout</text>
        </>
      )}
      <rect x={38} y={188} width={115} height={32} rx={night ? 3 : 8} fillOpacity={0.13} />
      <text x={50} y={209} fontSize={14} fontWeight={550}>View queue →</text>
      <text x={170} y={209} fontSize={14}>Statistics</text>

      {card(progressX, 60, 702 - progressX, 178)}
      <text x={progressX + 17} y={90} fontSize={16} fontWeight={600}>Progress</text>
      <text x={progressX + 17} y={140} fontSize={36} fontWeight={550}>50%</text>
      <text x={610} y={star || prism ? 110 : 137}>3 of 6 tickets</text>
      {deco || night ? Array.from({ length: 38 }, (_, i) => (
        <rect key={i} x={progressX + 17 + i * length / 38} y={157} width={length / 38 * 0.6}
          height={17} fill={accent} fillOpacity={i < 19 ? 1 : 0.2} />
      )) : star || prism ? (
        <g strokeWidth={8} fill="none">
          <circle cx={642} cy={169} r={34} stroke={ink} strokeOpacity={0.16} />
          <circle cx={642} cy={169} r={34} stroke={accent} strokeDasharray="107 107" transform="rotate(-90 642 169)" />
        </g>
      ) : (
        <>
          <rect x={progressX + 17} y={158} width={length} height={7} rx={4} fillOpacity={0.1} />
          <rect x={progressX + 17} y={158} width={length / 2} height={7} rx={4} fill={accent} />
        </>
      )}
      <text x={progressX + 17} y={207} opacity={0.8}>Development</text>

      {card(18, 252, work, 151)}
      <text x={33} y={281} fontSize={16} fontWeight={600}>Current work</text>
      {["Gateway timeout", "Session tools", "Theme picker"].map((label, i) => (
        <g key={label} transform={`translate(18 ${i * 31})`}>
          <circle cx={19} cy={311} r={4} fill={accent} />
          <text x={33} y={316} fontSize={14}>{label}</text>
        </g>
      ))}
      <g transform={`translate(${work + 30} 0)`}>
        {card(0, 252, activity, 151)}
        <text x={15} y={281} fontSize={16} fontWeight={600}>Project activity</text>
        {Array.from({ length: 37 }, (_, i) => {
          const height = 5 + i * i * 11 % 44;
          return <rect key={i} x={16 + i * (activity - 30) / 37} y={351 - height}
            height={height} width={3} rx={1} fill={accent} fillOpacity={0.84} />;
        })}
        <text x={15} y={379} fontSize={12} fontWeight={400} opacity={0.72}>24 hours</text>
      </g>
      <g transform={`translate(${702 - agents} 0)`}>
        {card(0, 252, agents, 151)}
        <text x={15} y={281} fontSize={16} fontWeight={600}>Linked agents</text>
        {[0, 1, 2, 3].map(i => (
          <g key={i} transform={`translate(${15 + 32 * i} 303)`} fill={accent}>
            <rect width={25} height={25} rx={5} fillOpacity={0.16} />
            <rect x={5} y={7} width={15} height={10} rx={2} fillOpacity={0.8} />
            <rect x={8} y={10} width={3} height={3} fill={background} />
            <rect x={14} y={10} width={3} height={3} fill={background} />
          </g>
        ))}
        <text x={15} y={368}>All 4 agents →</text>
      </g>
    </svg>
  );
});
