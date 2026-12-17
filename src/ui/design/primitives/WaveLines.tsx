// The v5 profile artwork: 32 flowing lines fading in from the left.
const LINES = Array.from({ length: 32 }, (_, i) =>
  `M0 ${6 * i} C145 ${170 - 5 * i} 205 ${-70 + 11 * i} 315 ${73 + 3 * i} S425 ${-25 + 4 * i} 465 ${120 - 4 * i}`,
);

export function WaveLines({ className }: { className: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      viewBox="0 0 440 160"
      preserveAspectRatio="none"
      fill="none"
      stroke="currentColor"
      strokeWidth=".85"
    >
      {LINES.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
