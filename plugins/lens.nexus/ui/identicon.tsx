// ID-1 — deterministic GitHub-style identicons (Threads & Agents route spec).
// Algorithm ported VERBATIM from the wire reference
// (internal/threads-agents-route/wire/variants/nexus-threads.html, nxIdenticon)
// so production marks are pixel-identical to the approved shape: FNV-1a seed,
// LCG bit stream, 5x5 grid mirrored around the center column, hue from hash.
// Same agent name → same mark everywhere (transcript, members, brief hero,
// hovercard). Harness identity stays on the badge, never the avatar.

/** FNV-1a over the name — the shared seed for the mark. */
export function identiconSeed(name: string): number {
  let h = 2166136261;
  const s = name || "?";
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h;
}

export type IdenticonMark = {
  /** Filled cells as [x, y] on the 5x5 grid, mirror included. */
  cells: readonly (readonly [number, number])[];
  /** Foreground/background — hue derived from the seed. */
  color: string;
  bg: string;
};

export function identiconMark(name: string): IdenticonMark {
  const h = identiconSeed(name);
  const hue = h % 360;
  let x = h >>> 0;
  // The wire's literal `x * 1103515245` overflows the double mantissa (the
  // product tops 2^61), rounding the low bits to zero — bit 5 came out 0 for
  // EVERY seed, so every wire mark was an empty grid. Math.imul is the
  // correct 32-bit LCG the wire intended.
  const nextBit = () => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 5) & 1;
  };
  const cells: (readonly [number, number])[] = [];
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 3; c++) {
      if (nextBit()) {
        cells.push([c, r]);
        if (c < 2) cells.push([4 - c, r]);
      }
    }
  }
  return {
    cells,
    color: `hsl(${hue} 60% 62%)`,
    bg: `hsl(${hue} 24% 15%)`,
  };
}

/** The avatar mark. Sizes via the parent box; the SVG fills 80% like the wire. */
export function Identicon({ name, className }: { name: string; className?: string }) {
  const mark = identiconMark(name);
  return (
    <svg
      className={className ? `nx-identicon ${className}` : "nx-identicon"}
      viewBox="-0.6 -0.6 6.2 6.2"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <rect x="-0.6" y="-0.6" width="6.2" height="6.2" rx="1.1" fill={mark.bg} />
      <g fill={mark.color}>
        {mark.cells.map(([cx, cy]) => (
          <rect key={`${cx}-${cy}`} x={cx} y={cy} width="1" height="1" />
        ))}
      </g>
    </svg>
  );
}
