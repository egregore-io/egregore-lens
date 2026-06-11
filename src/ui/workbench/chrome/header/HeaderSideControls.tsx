import type { ReactNode } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { HeaderIcon, RightPanelToggleIcon } from "./HeaderIcons";

type HeaderSideControlsProps = {
  children?: ReactNode;
  freezeSideHeader: boolean;
  isSideHeaderClosing: boolean;
  onToggleSide: () => void;
  onToggleSideMaximized: () => void;
  sideHeaderMinWidth: string;
  sideHeaderWidth: string;
  sideIsMaximized: boolean;
  sideOpen: boolean;
};

export function HeaderSideControls({
  children,
  freezeSideHeader,
  isSideHeaderClosing,
  onToggleSide,
  onToggleSideMaximized,
  sideHeaderMinWidth,
  sideHeaderWidth,
  sideIsMaximized,
  sideOpen,
}: HeaderSideControlsProps) {
  return (
    <div
      aria-hidden={!sideOpen && !freezeSideHeader}
      data-freezing={freezeSideHeader ? "true" : undefined}
      data-side-closing={isSideHeaderClosing ? "true" : undefined}
      className="lens-header-side-slot"
      style={{
        flexBasis: sideHeaderWidth,
        minWidth: sideHeaderMinWidth,
        width: sideHeaderWidth,
      }}
    >
      <div className="lens-header-side-content">
        <div
          className="lens-header-side-tab-area"
          data-visible={sideOpen || freezeSideHeader ? "true" : "false"}
        >
          {children}
        </div>
        {sideOpen || freezeSideHeader ? (
          <div className="lens-header-pill-group lens-header-side-actions">
            <HeaderIcon
              title={
                sideIsMaximized ? "Restore side panel" : "Maximize side panel"
              }
              onClick={onToggleSideMaximized}
            >
              {sideIsMaximized ? (
                <Minimize2 className="lens-shell-glyph-sm" />
              ) : (
                <Maximize2 className="lens-shell-glyph-sm" />
              )}
            </HeaderIcon>
            <HeaderIcon title="Hide side panel" onClick={onToggleSide}>
              <RightPanelToggleIcon open={sideOpen} />
            </HeaderIcon>
          </div>
        ) : (
          <div className="lens-header-pill-group lens-header-side-actions">
            <HeaderIcon title="Show side panel" onClick={onToggleSide}>
              <RightPanelToggleIcon open={sideOpen} />
            </HeaderIcon>
          </div>
        )}
      </div>
    </div>
  );
}
