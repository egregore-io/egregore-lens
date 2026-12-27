import { useId } from "react";

// Local SVG ids keep the artwork independent across multiple Nexus panes.
export function NexusNetwork() {
  const id = useId();
  return (
    <svg
      className="nx-network"
      aria-hidden="true"
      viewBox="-360 -180 720 360"
      fill="none"
    >
      <defs>
        <pattern
          id={id}
          width="83.14"
          height="144"
          patternUnits="userSpaceOnUse"
          x="-41.57"
          y="-72"
        >
          <path
            d="M0 24 41.57 0 83.14 24V72L41.57 96 0 72ZM41.57 96V144"
            stroke="currentColor"
            strokeOpacity=".16"
          />
          <circle
            r="1.6"
            cx="41.57"
            cy="96"
            fill="currentColor"
            opacity=".35"
          />
        </pattern>
      </defs>
      <rect x="-360" y="-180" width="720" height="360" fill={`url(#${id})`} />
      <path
        stroke="currentColor"
        opacity=".4"
        d="M-332.56 24 -291 0V-48L-249.42 -72 -207.85 -48V0L-166.28 24 -124.71 0V-48L-83.14 -72M207.85 -144V-96L166.28 -72V-24M83.14 72 124.71 96 166.28 72 207.85 96V144M249.42 72V24L291 0 332.56 24"
      />
      <circle r="76" fill="var(--lens-bg-primary)" opacity=".9" />
      {[0, 60, 120, 180, 240, 300].map((angle) => (
        <g key={angle} transform={`rotate(${angle})`}>
          <path
            d="M0 -72V-120l41.57 -24"
            stroke="currentColor"
            strokeOpacity=".34"
          />
          <circle cy="-120" r="2" fill="currentColor" />
          <circle cy="-120" r="7" fill="currentColor" opacity=".06" />
        </g>
      ))}
      <g transform="scale(3) translate(-32 -32)">
        <MarkPaths />
      </g>
    </svg>
  );
}

export function NexusMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 64 64"
      width="36"
      height="36"
    >
      <MarkPaths />
    </svg>
  );
}
function MarkPaths() {
  return <path d="M32 8L23.06 13.16L29.72 17.01L29.72 23L28.68 30.08L23.07 34.53L17.87 37.53L11.22 33.68L11.22 44L20.15 49.16L20.15 41.47L25.35 38.47L32 35.84L38.65 38.47L43.85 41.47L43.85 49.16L52.78 44L52.78 33.68L46.13 37.53L40.93 34.53L35.32 30.08L34.28 23L34.28 17.01L40.94 13.16ZM11.22 32.43L16.26 35.34L16.26 22.91L27.02 16.69L21.98 13.78L11.22 20ZM32 56L42.77 49.78L42.77 43.96L32 50.18L21.23 43.96L21.23 49.78ZM52.78 20L42.02 13.78L36.98 16.69L47.74 22.91L47.74 35.34L52.78 32.43Z" fill="currentColor" />;
}
