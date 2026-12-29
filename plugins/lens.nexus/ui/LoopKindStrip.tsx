import { Bell, Radio, Terminal } from "lucide-react";
import type { LoopKind } from "./loopsApi";
import { collections, type Job } from "./projectJobModel";

const signals = {
  reminder: {
    Icon: Bell,
    action: "Send a message",
    points: [
      [0, 0],
      [0, -30],
      [13, -7.5],
      [-26, -15],
    ],
  },
  script: {
    Icon: Terminal,
    action: "Run a command",
    points: [
      [26, 15],
      [-26, -15],
      [0, 0],
      [0, 30],
      [26, -15],
    ],
  },
  watcher: {
    Icon: Radio,
    action: "Stay on duty",
    points: [
      [0, 0],
      [26, -15],
      [-18.72, 10.8],
    ],
  },
};
const kinds = Object.keys(signals) as LoopKind[];
const hex = "M0 -30 26 -15V15L0 30 -26 15V-15Z";

/** The kind of a job as a drawing of lines. */
export function KindNetwork({ kind }: { kind: LoopKind }) {
  return (
    <svg
      aria-hidden="true"
      className="nxl-network"
      viewBox="-72 -48 144 96"
      fill="none"
      stroke="currentColor"
    >
      {[
        [0, 0],
        [52, 0],
        [-52, 0],
        [26, 45],
        [-26, 45],
        [26, -45],
        [-26, -45],
      ].map(([x, y]) => (
        <path
          key={x + ":" + y}
          d={hex}
          transform={`translate(${x} ${y})`}
          opacity={0.14}
        />
      ))}
      {kind === "reminder" && (
        <>
          <path d={hex} opacity={0.55} />
          <path d={hex} transform="scale(.66)" opacity={0.36} />
          <path d="M-26 -15 0 0V-30M0 0 13 -7.5" />
        </>
      )}
      {kind === "script" && (
        <>
          <path
            d="M-52 0 -26 -15 0 0 26 -15V15L0 30M-26 -15V15L0 30"
            opacity={0.8}
          />
          <path d="M-26 15 0 0V30" opacity={0.35} />
        </>
      )}
      {kind === "watcher" &&
        [
          [0.43, 0.85],
          [0.72, 0.48],
          [1, 0.28],
          [1.28, 0.14],
        ].map(([scale, opacity]) => (
          <path
            key={scale}
            d={hex}
            transform={`scale(${scale})`}
            vectorEffect="non-scaling-stroke"
            opacity={opacity}
          />
        ))}
      {signals[kind].points.map(([x, y], i) => (
        <circle
          key={i}
          cx={x}
          cy={y}
          r={i ? 2 : 3.2}
          fill="currentColor"
          stroke="none"
        />
      ))}
    </svg>
  );
}

export function LoopKindStrip({
  jobs,
  selected,
  choose,
  summary,
}: {
  jobs: readonly Job[];
  selected: LoopKind | null;
  choose(kind: LoopKind | null): void;
  summary?(kind: LoopKind): string;
}) {
  return (
    <div
      role="group"
      aria-label={summary ? "Filter by job type" : "Filter by kind"}
    >
      <div className="nxl-signals">
        {kinds.map((kind) => {
          const { Icon, action } = signals[kind];
          const count = jobs.filter((job) => job.kind === kind).length;
          return (
            <button
              type="button"
              key={kind}
              data-kind={kind}
              aria-label={collections[kind] + " " + count}
              title={summary?.(kind) ?? action}
              aria-pressed={selected === kind}
              onClick={() => choose(selected === kind ? null : kind)}
            >
              <KindNetwork kind={kind} />
              <span>
                <Icon size={17} aria-hidden="true" />
                {count}
              </span>
              <b>{collections[kind]}</b>
              <small>{action}</small>
            </button>
          );
        })}
      </div>
    </div>
  );
}
