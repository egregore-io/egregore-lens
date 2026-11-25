// A ticket's status ring (Linear-style progress ring: empty, partial, filled
// with a check; blocked has a dot, backlog is dashed).
// Drawn from the STAGE only, so the Action Board (which maps a custom column
// to its stage) and a reference chip draw the same ring.
const STATUS_RING: Record<string, { progress: number; tone: string }> = {
  backlog: { progress: 0, tone: "var(--lens-text-faint)" },
  todo: { progress: 0, tone: "var(--lens-text-muted)" },
  in_progress: { progress: 0.45, tone: "var(--lens-warning)" },
  in_review: { progress: 0.8, tone: "var(--lens-accent)" },
  blocked: { progress: 0.45, tone: "var(--lens-danger)" },
  done: { progress: 1, tone: "var(--lens-good)" },
  cancelled: { progress: 0, tone: "var(--lens-text-faint)" },
};

export function StatusRingGlyph({ stage }: { stage: string }) {
  const status = stage in STATUS_RING ? stage : "todo";
  const meta = STATUS_RING[status];
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg className="lens-board-status-ring" viewBox="0 0 14 14" role="img" aria-hidden="true">
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke={meta.tone}
        strokeOpacity={status === "done" ? 1 : 0.35}
        strokeWidth="1.5"
        strokeDasharray={status === "backlog" ? "2 2.5" : undefined}
      />
      {meta.progress > 0 && status !== "done" ? (
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke={meta.tone}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={`${meta.progress * circumference} ${circumference}`}
          transform="rotate(-90 7 7)"
        />
      ) : null}
      {status === "done" ? (
        <>
          <circle cx="7" cy="7" r={radius} fill={meta.tone} />
          <path
            d="M4.8 7.2l1.6 1.6 2.9-3.4"
            fill="none"
            stroke="var(--lens-bg-primary)"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : null}
      {status === "blocked" ? <circle cx="7" cy="7" r="1.6" fill={meta.tone} /> : null}
    </svg>
  );
}
