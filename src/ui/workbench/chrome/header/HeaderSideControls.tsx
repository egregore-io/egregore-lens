import { Maximize2, Minimize2 } from "lucide-react";
import { HeaderIcon, RightPanelToggleIcon } from "./HeaderIcons";

type HeaderSideControlsProps = {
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
      className={`lens-header-side-slot ${
        freezeSideHeader ? "pointer-events-none" : "pointer-events-auto"
      } flex h-full min-w-0 shrink-0 items-center justify-end overflow-hidden bg-transparent`}
      style={{ width: sideHeaderWidth, minWidth: sideHeaderMinWidth }}
    >
      <div className="lens-header-side-content flex h-full min-w-0 items-center justify-end">
        <div
          className={`h-full min-w-0 flex-1 items-center overflow-hidden pl-1 ${
            sideOpen || freezeSideHeader ? "flex" : "hidden"
          }`}
        />
        {sideOpen || freezeSideHeader ? (
          <div className="lens-header-pill-group flex shrink-0 items-center gap-1">
            <HeaderIcon
              title={
                sideIsMaximized ? "Restore side panel" : "Maximize side panel"
              }
              onClick={onToggleSideMaximized}
            >
              {sideIsMaximized ? (
                <Minimize2 className="size-3.5" />
              ) : (
                <Maximize2 className="size-3.5" />
              )}
            </HeaderIcon>
            <HeaderIcon title="Hide side panel" onClick={onToggleSide}>
              <RightPanelToggleIcon open={sideOpen} />
            </HeaderIcon>
          </div>
        ) : (
          <div className="lens-header-pill-group flex shrink-0 items-center">
            <HeaderIcon title="Show side panel" onClick={onToggleSide}>
              <RightPanelToggleIcon open={sideOpen} />
            </HeaderIcon>
          </div>
        )}
      </div>
    </div>
  );
}
