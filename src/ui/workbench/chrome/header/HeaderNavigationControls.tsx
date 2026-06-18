import { ChevronLeft, ChevronRight } from "lucide-react";
import { HeaderIcon, RailToggleIcon } from "./HeaderIcons";

type HeaderNavigationControlsProps = {
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onToggleRail: () => void;
  railOpen: boolean;
};

export function HeaderNavigationControls({
  canGoBack,
  canGoForward,
  onBack,
  onForward,
  onToggleRail,
  railOpen,
}: HeaderNavigationControlsProps) {
  return (
    <div className="lens-header-pill-group">
      <HeaderIcon
        title={railOpen ? "Hide sidebar" : "Show sidebar"}
        onClick={onToggleRail}
        active={railOpen}
        data-testid="rail-toggle"
      >
        <RailToggleIcon open={railOpen} />
      </HeaderIcon>
      <HeaderIcon title="Back" disabled={!canGoBack} onClick={onBack}>
        <ChevronLeft className="lens-shell-glyph-sm" />
      </HeaderIcon>
      <HeaderIcon title="Forward" disabled={!canGoForward} onClick={onForward}>
        <ChevronRight className="lens-shell-glyph-sm" />
      </HeaderIcon>
    </div>
  );
}
