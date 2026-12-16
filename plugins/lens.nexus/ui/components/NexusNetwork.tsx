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
      <g
        transform="scale(3) translate(-32 -32)"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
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
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <MarkPaths />
    </svg>
  );
}
function MarkPaths() {
  return (
    <>
      <path d="M32 8 L53 20 L53 44 L32 56 L11 44 L11 20 Z" />
      <path
        d="M32 17.6 L44.6 24.8 L44.6 39.2 L32 46.4 L19.4 39.2 L19.4 24.8 Z"
        strokeOpacity="0.42"
      />
      <path d="M32 32 L32 8 M32 32 L11 44 M32 32 L53 44" strokeOpacity="0.5" />
      <path
        d="M34.8 32 L32 24.6 L29.2 32 Z M30.6 29.6 L25.6 35.6 L33.4 34.4 Z M30.6 34.4 L38.4 35.6 L33.4 29.6 Z"
        fill="currentColor"
        stroke="none"
      />
      <circle cx="53" cy="20" r="2" fill="currentColor" />
      <circle cx="11" cy="20" r="2" fill="currentColor" />
      <circle cx="32" cy="17.6" r="2" fill="currentColor" />
      <circle cx="44.6" cy="24.8" r="2" fill="currentColor" />
      <circle cx="19.4" cy="24.8" r="2" fill="currentColor" />
    </>
  );
}
