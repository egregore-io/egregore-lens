import type { ReactNode } from "react";
import { HeaderIcon, RightPanelToggleIcon } from "./HeaderIcons";

type HeaderSideControlsProps = {
  children?: ReactNode;
  freezeSideHeader: boolean;
  isSideHeaderClosing: boolean;
  onToggleSide: () => void;
  sideHeaderMinWidth: string;
  sideHeaderWidth: string;
  sideOpen: boolean;
};

export function HeaderSideControls({
  children,
  freezeSideHeader,
  isSideHeaderClosing,
  onToggleSide,
  sideHeaderMinWidth,
  sideHeaderWidth,
  sideOpen,
}: HeaderSideControlsProps) {
  return (
    <div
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
            {/* One expand per pane: the frame row's expand (Owner 2026-11-25,
                surface header notes 7); the panel-wide maximize is gone. */}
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
