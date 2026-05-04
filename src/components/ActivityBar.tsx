// Vertical icon strip on the left edge — Zed/VS Code style.
// Each button toggles a panel; the active state shows a left-edge indicator.
//
// Icons are inline SVGs so we don't pay an icon-library dependency.

import type { ReactNode } from "react";

export interface ActivityItem {
  id: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  onToggle: () => void;
  group?: "primary" | "footer";
}

interface Props {
  items: ActivityItem[];
  brandSrc?: string;
}

export function ActivityBar({ items, brandSrc }: Props) {
  const primary = items.filter((i) => (i.group ?? "primary") === "primary");
  const footer = items.filter((i) => i.group === "footer");

  return (
    <nav className="activity-bar" aria-label="Activity bar">
      {brandSrc && (
        <div className="activity-brand" title="Lens">
          <img src={brandSrc} alt="" />
        </div>
      )}
      <div className="activity-group">
        {primary.map((it) => (
          <ActivityButton key={it.id} item={it} />
        ))}
      </div>
      <div className="activity-spacer" />
      <div className="activity-group">
        {footer.map((it) => (
          <ActivityButton key={it.id} item={it} />
        ))}
      </div>
    </nav>
  );
}

function ActivityButton({ item }: { item: ActivityItem }) {
  return (
    <button
      type="button"
      className={`activity-btn ${item.active ? "is-active" : ""}`}
      onClick={item.onToggle}
      title={item.label}
      aria-label={item.label}
      aria-pressed={item.active}
    >
      {item.icon}
    </button>
  );
}

// ============================================================
// Icons — 16px viewbox, 1.5 stroke. Used by the Activity Bar.
// ============================================================
const ICON_PROPS = {
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export const Icons = {
  Files: (
    <svg {...ICON_PROPS}>
      <path d="M2 4.5a1 1 0 0 1 1-1h3.5l1.5 1.5H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.5Z" />
    </svg>
  ),
  Terminal: (
    <svg {...ICON_PROPS}>
      <rect x="2" y="3" width="12" height="10" rx="1" />
      <path d="M5 7l2 1.5L5 10" />
      <path d="M8.5 10.5h2.5" />
    </svg>
  ),
  Side: (
    <svg {...ICON_PROPS}>
      <rect x="2" y="3" width="12" height="10" rx="1" />
      <path d="M10 3v10" />
    </svg>
  ),
  Inspector: (
    <svg {...ICON_PROPS}>
      <circle cx="7" cy="7" r="3.5" />
      <path d="M9.5 9.5l3 3" />
    </svg>
  ),
  Logs: (
    <svg {...ICON_PROPS}>
      <path d="M3 4h10" />
      <path d="M3 8h10" />
      <path d="M3 12h7" />
    </svg>
  ),
  // User-card stack = model profiles. Reusable agent boot bundles
  // (model, instructions, scaffolds) — click to switch agents.
  Profiles: (
    <svg {...ICON_PROPS}>
      <circle cx="8" cy="5.5" r="2.2" />
      <path d="M3.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4" />
    </svg>
  ),
  // Page with lines = internal notes scaffold panel.
  Notes: (
    <svg {...ICON_PROPS}>
      <rect x="3" y="2.5" width="9" height="11" rx="0.8" />
      <path d="M5 5.5h5" />
      <path d="M5 8h5" />
      <path d="M5 10.5h3.5" />
    </svg>
  ),
  // Checked box + line = task list scaffold panel.
  Tasks: (
    <svg {...ICON_PROPS}>
      <rect x="2.5" y="3" width="3" height="3" rx="0.4" />
      <path d="M3.1 4.5 4 5.4 5.2 3.6" />
      <path d="M7 4.5h6.5" />
      <rect x="2.5" y="9" width="3" height="3" rx="0.4" />
      <path d="M7 10.5h6.5" />
    </svg>
  ),
  // Stack of cards = the session history. Click to toggle the sessions
  // sidebar listing every saved conversation.
  Sessions: (
    <svg {...ICON_PROPS}>
      <rect x="3" y="2.5" width="9" height="2" rx="0.5" />
      <rect x="3" y="6" width="10" height="2" rx="0.5" />
      <rect x="3" y="9.5" width="11" height="3.5" rx="0.6" />
    </svg>
  ),
  // Cog = settings. Tabler-style gear silhouette: a circular body with
  // eight rounded teeth and a central hub. 24x24 viewBox so the path
  // can be lifted directly from Tabler/Heroicons without fiddly
  // re-scaling; the outer width/height keep it the same visual size
  // as the other 16px icons.
  Settings: (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10.325 4.317c.426 -1.756 2.924 -1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543 -.94 3.31 .826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756 .426 1.756 2.924 0 3.35a1.724 1.724 0 0 0 -1.066 2.573c.94 1.543 -.826 3.31 -2.37 2.37a1.724 1.724 0 0 0 -2.572 1.065c-.426 1.756 -2.924 1.756 -3.35 0a1.724 1.724 0 0 0 -2.573 -1.066c-1.543 .94 -3.31 -.826 -2.37 -2.37a1.724 1.724 0 0 0 -1.065 -2.572c-1.756 -.426 -1.756 -2.924 0 -3.35a1.724 1.724 0 0 0 1.066 -2.573c-.94 -1.543 .826 -3.31 2.37 -2.37c1 .608 2.296 .07 2.572 -1.065z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ),
  // Page-with-lines = system instructions panel (markdown editor).
  Instructions: (
    <svg {...ICON_PROPS}>
      <path d="M3.5 2h6L12.5 5v9a0.5 0.5 0 0 1-0.5 0.5h-8.5A0.5 0.5 0 0 1 3 14V2.5A0.5 0.5 0 0 1 3.5 2Z" />
      <path d="M9.5 2v3h3" />
      <path d="M5.5 8h5M5.5 10.5h5M5.5 6h2" />
    </svg>
  ),
};
