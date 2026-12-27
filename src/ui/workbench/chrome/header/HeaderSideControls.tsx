import type { ReactNode } from "react";
import { HeaderIcon, RightPanelToggleIcon } from "./HeaderIcons";
import { TitlebarPortal } from "../titlebarSlots";
import "./header-controls.css";

type HeaderSideControlsProps = {
  children?: ReactNode;
  freezeSideHeader: boolean;
  isSideHeaderClosing: boolean;
  onToggleSide: () => void;
  sideHeaderMinWidth: string;
  sideHeaderWidth: string;
  sideOpen: boolean;
  /** Its tabs are drawn: not over a pane that has a row of its own there. */
  stripShown?: boolean;
};

export function HeaderSideControls({
  children,
  freezeSideHeader,
  isSideHeaderClosing,
  onToggleSide,
  sideHeaderMinWidth,
  sideHeaderWidth,
  sideOpen,
  stripShown = sideOpen,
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
        {/* While the narrow right overlay shows, the strip sits at its top
            (the header keeps no width for the rail then). */}
        <TitlebarPortal slot="narrow-rail">
          <div
            className="lens-header-side-tab-area"
            data-visible={stripShown || freezeSideHeader ? "true" : "false"}
          >
            {children}
          </div>
        </TitlebarPortal>
        {/* the side-panel toggle sits in the title bar (no control on a
            plate's corner); in place when there is no title bar. */}
        <TitlebarPortal slot="end">
        {sideOpen || freezeSideHeader ? (
          <div className="lens-header-pill-group lens-header-side-actions" data-narrow-rail-control="">
            {/* One expand per pane: the frame row's expand (
                surface header notes 7); the panel-wide maximize is gone. */}
            <HeaderIcon title="Hide side panel" onClick={onToggleSide}>
              <RightPanelToggleIcon open={sideOpen} />
            </HeaderIcon>
          </div>
        ) : (
          <div className="lens-header-pill-group lens-header-side-actions" data-narrow-rail-control="">
            <HeaderIcon title="Show side panel" onClick={onToggleSide}>
              <RightPanelToggleIcon open={sideOpen} />
            </HeaderIcon>
          </div>
        )}
        </TitlebarPortal>
      </div>
    </div>
  );
}
