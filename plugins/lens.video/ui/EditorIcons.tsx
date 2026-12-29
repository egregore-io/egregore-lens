import { memo } from "react";

type IconProps = { size?: number; className?: string };

function DecoIcon({
  size = 16,
  className,
  children,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      className={className ? `lv-ico ${className}` : "lv-ico"}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const SplitIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M12 3v18M8 7H4v10h4M16 7h4v10h-4" />
  </DecoIcon>
);

export const TrimIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M7 4v16M17 4v16M3 8h4M3 16h4M17 8h4M17 16h4" />
  </DecoIcon>
);

export const DeleteIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
  </DecoIcon>
);

export const BlendIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M3 6h9v12H3zM12 6h9v12h-9zM9 12h6M13 10l2 2-2 2" />
  </DecoIcon>
);

export const FlagIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M6 21V4M6 5h11l-2.5 4L17 13H6" />
  </DecoIcon>
);

export const SnapIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M6 4v8a6 6 0 0 0 12 0V4M6 8h4M14 8h4M10 4v8a2 2 0 0 0 4 0V4" />
  </DecoIcon>
);

export const PlusIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M12 5v14M5 12h14" />
  </DecoIcon>
);

export const MicIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6 11a6 6 0 0 0 12 0M12 17v3" />
  </DecoIcon>
);

export const SendUpIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </DecoIcon>
);

export const TickIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </DecoIcon>
);

export const CloseIcon = (p: IconProps) => (
  <DecoIcon {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </DecoIcon>
);

const FACE_PALETTE = [
  "#7b9acc", // muted steel
  "#c678b5", // muted orchid
  "#78b887", // muted sage
  "#c99d66", // muted ochre
  "#6faec2", // muted cyan
  "#c47c7c", // muted rose
];

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic 5×5 symmetric pixel face matching Lens agent avatars. */
export const AgentFace = memo(function AgentFace({
  name,
  seed,
}: {
  name?: string;
  seed?: string;
}) {
  const key = (seed || name || "editor").trim().toLowerCase();
  const h = hashSeed(key);
  const color = FACE_PALETTE[h % FACE_PALETTE.length];
  const cells: Array<[number, number]> = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      const bit = (h >>> ((y * 3 + x) % 24)) & 1;
      const forceBody = (y === 1 && (x === 0 || x === 2)) || (y === 2 && x === 1) || (y === 3 && x === 1);
      const isEye = y === 1 && x === 1;
      if (!isEye && (bit || forceBody)) {
        cells.push([x, y]);
        if (x < 2) cells.push([4 - x, y]);
      }
    }
  }
  return (
    <i className="lv-face" aria-hidden="true">
      <svg viewBox="-0.6 -0.6 6.2 6.2" fill={color}>
        {cells.map(([x, y]) => (
          <rect key={`${x}-${y}`} x={x} y={y} width={0.96} height={0.96} rx={0.14} />
        ))}
      </svg>
    </i>
  );
});
