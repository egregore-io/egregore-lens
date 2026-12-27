import type { ReactNode } from "react";
import { StampedIcon, type StampedIconName } from "@/ui/design/icons/StampedIcon";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  IconButton,
} from "@/ui/design/primitives";
import type { DockItem } from "./WorkspaceDockPreferences";

/** What a place does while the rail is folded: it opens its page. */
export type FoldedPlace = {
  id: string;
  label: string;
  icon: StampedIconName | DockItem["Icon"];
  active?: boolean;
  disabled?: boolean;
  open(): void;
  /** Its panel, shown in a flyout while the pointer rests on the icon. */
  peek?: ReactNode;
  /** Gives the number of things there that wait for the person. */
  withCount?(render: (count: number) => ReactNode): ReactNode;
};

/** One icon of the folded rail, with its name on hover. */
function FoldedButton({ place }: { place: FoldedPlace }) {
  const { label, icon: Icon, active = false, disabled, open, peek, withCount } = place;
  const draw = (count = 0) => {
    const description = count
      ? `${count} need${count === 1 ? "s" : ""} you`
      : undefined;
    const button = (
      <IconButton
        variant="ghost"
        size="icon"
        title={peek ? undefined : description ? `${label} · ${description}` : label}
        aria-label={label}
        aria-description={description}
        disabled={disabled}
        onClick={open}
        className="lens-spine-btn"
        data-rail-active={active ? "true" : "false"}
      >
        {typeof Icon === "string" ? (
          <StampedIcon name={Icon} />
        ) : (
          <Icon className="lens-rail-icon" />
        )}
      </IconButton>
    );
    if (!peek) return button;
    return (
      <HoverCard openDelay={250} closeDelay={150}>
        <HoverCardTrigger asChild>{button}</HoverCardTrigger>
        <HoverCardContent side="right" align="start" className="lens-rail-peek-card">
          <div className="lens-rail-peek-head">{label}</div>
          <div className="lens-rail-peek-body">{peek}</div>
        </HoverCardContent>
      </HoverCard>
    );
  };
  return <>{withCount ? withCount(draw) : draw()}</>;
}

/**
 * The dock, standing. It follows the order the person gave the dock, leaves
 * out what they hid, and ends with what they pinned to the folded rail.
 */
export function FoldedDock({
  tabs,
  places,
  pinned,
  onExpand,
}: {
  tabs: DockItem[];
  places: FoldedPlace[];
  pinned: FoldedPlace[];
  /** Opens the rail at a tab that has no page of its own. */
  onExpand(id: string): void;
}) {
  const byId = new Map(places.map((place) => [place.id, place]));
  const shown = tabs.map(
    (tab): FoldedPlace =>
      byId.get(tab.id) ?? {
        id: tab.id,
        label: tab.label,
        icon: tab.id === "workspace" ? "workspace" : tab.Icon,
        active: tab.id === "workspace" && !places.some((place) => place.active),
        open: () => onExpand(tab.id),
      },
  );
  return (
    <nav className="lens-spine-dock" aria-label="Places">
      {[...shown, ...pinned].map((place) => (
        <FoldedButton key={place.id} place={place} />
      ))}
    </nav>
  );
}
