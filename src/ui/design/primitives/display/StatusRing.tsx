import { activityTone } from "../../tokens/activityTone";

// A ticket's status ring (Linear-style progress ring: empty, partial, filled
// with a check; blocked has a dot, backlog is dashed).
// Drawn from the STAGE only, so the Action Board (which maps a custom column
// to its stage) and a reference chip draw the same ring.
const progressByStage = new Map<string, number>([
  ["backlog", 0], ["todo", 0], ["in_progress", 0.45], ["in_review", 0.8],
  ["blocked", 0.45], ["done", 1], ["cancelled", 0],
]);

export function StatusRingGlyph({ stage }: { stage: string }) {
  const status = progressByStage.has(stage) ? stage : "todo";
  const progress = progressByStage.get(status) ?? 0;
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg className="lens-board-status-ring" data-activity-tone={activityTone(status)} data-work-status={status} viewBox="0 0 14 14" role="img" aria-hidden="true">
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="var(--activity-ink)"
        strokeOpacity={status === "done" ? 1 : status === "cancelled" ? 0.2 : 0.35}
        strokeWidth="1.5"
        strokeDasharray={status === "backlog" ? "2 2.5" : undefined}
      />
      {progress > 0 && status !== "done" ? (
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke="var(--activity-ink)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={`${progress * circumference} ${circumference}`}
          transform="rotate(-90 7 7)"
        />
      ) : null}
      {status === "done" ? (
        <>
          <circle cx="7" cy="7" r={radius} fill="var(--activity-ink)" />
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
      {status === "blocked" ? <circle cx="7" cy="7" r="1.6" fill="var(--activity-ink)" /> : null}
    </svg>
  );
}
