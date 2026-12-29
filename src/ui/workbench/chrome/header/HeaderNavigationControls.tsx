import { ChevronLeft, ChevronRight } from "lucide-react";
import { HeaderIcon, RailToggleIcon } from "./HeaderIcons";

type HeaderNavigationControlsProps = {
  canGoBack: boolean;
  canGoForward: boolean;
  hideRailToggle?: boolean;
  onBack: () => void;
  onForward: () => void;
  onToggleRail: () => void;
  railOpen: boolean;
  railToggleDisabled?: boolean;
};

export function HeaderNavigationControls({
  canGoBack,
  canGoForward,
  hideRailToggle = false,
  onBack,
  onForward,
  onToggleRail,
  railOpen,
  railToggleDisabled = false,
}: HeaderNavigationControlsProps) {
  return (
    <div className="lens-header-pill-group">
      {hideRailToggle ? null : (
        <HeaderIcon
          title={railOpen ? "Hide sidebar" : "Show sidebar"}
          disabled={railToggleDisabled}
          onClick={onToggleRail}
          active={railOpen}
          data-testid="rail-toggle"
        >
          <RailToggleIcon open={railOpen} />
        </HeaderIcon>
      )}
      <HeaderIcon title="Back" disabled={!canGoBack} onClick={onBack}>
        <ChevronLeft className="lens-shell-glyph-sm" />
      </HeaderIcon>
      <HeaderIcon title="Forward" disabled={!canGoForward} onClick={onForward}>
        <ChevronRight className="lens-shell-glyph-sm" />
      </HeaderIcon>
    </div>
  );
}
