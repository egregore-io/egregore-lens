/**
 * One pane tab: the open thing's kind icon, its title, what the surface marks
 * for its tab (a chat's presence dot, story 2), a pin when it is kept
 * open, and its own close after the title (B-076). Moved here from
 * AppHeader (HeaderPaneTab) in the prior implementation story 1 so the right-rail strip and
 * every work-area pane strip draw the same tab; a strip adds its own extras
 * (drag, jump flash, drop marks) through the button props.
 */
import {
  forwardRef,
  type ComponentType,
  type SVGProps,
} from "react";
import { FileText, PanelRight, Pin, X } from "lucide-react";
import type { LayoutPort } from "@/ports";
import { Button, type ButtonProps } from "@/ui/design/primitives";
import { paneTabShortcutTarget } from "@/ui/design/patterns/navigation/tabShortcuts";
import {
  resolvePaneContribution,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { useSurfaceHeaderDeclaration, type SurfaceHeaderItem } from "./surfaceHeader";
import { ItemView } from "./SurfaceFrameRow";
import { useRailTabKeepOpen } from "./SurfaceTabMenu";
import "../layout/paneTabs.css";

export type PaneTabProps = Omit<ButtonProps, "onSelect" | "children"> & {
  pane: WorkbenchPane;
  surface: SurfaceInstance | undefined;
  port?: LayoutPort;
  /** The strip is window chrome (exclusive occupant): no tab semantics. */
  exclusive?: boolean;
  isActive: boolean;
  onClose: (pane: WorkbenchPane) => void;
  onSelect: (id: string) => void;
};

export const PaneTab = forwardRef<HTMLButtonElement, PaneTabProps>(function PaneTab(
  { pane, surface, port, exclusive = false, isActive, onClose, onSelect, ...buttonProps },
  ref,
) {
  const keepOpen = useRailTabKeepOpen(surface, port);
  const decl = useSurfaceHeaderDeclaration(surface?.id ?? "");
  const kept = decl?.keepOpen?.kept === true;
  // story 2: what the surface marks for its tab (a chat's presence dot),
  // drawn exactly as its own row draws it.
  const tabItems = decl?.items?.filter((item) => item.tab) ?? [];
  return (
    <Button
      {...buttonProps}
      ref={ref}
      {...paneTabShortcutTarget(pane.surfaceId ?? pane.id)}
      data-frame-shortcut-owner={surface?.id ?? pane.surfaceId ?? pane.id}
      data-drag-tab={exclusive ? undefined : surface?.id ?? pane.surfaceId ?? pane.id}
      aria-selected={exclusive ? undefined : isActive}
      onClick={() => onSelect(pane.id)}
      onDoubleClick={(event) => {
        if (keepOpen?.enabled) keepOpen.run();
        else buttonProps.onDoubleClick?.(event);
      }}
      role={exclusive ? undefined : "tab"}
      variant={isActive ? "primary" : "ghost"}
    >
      <PaneTabLabel pane={pane} onClose={onClose} kept={kept} tabItems={tabItems} />
    </Button>
  );
});

function PaneTabLabel({
  pane,
  onClose,
  kept = false,
  tabItems = [],
}: {
  pane: WorkbenchPane;
  onClose: (pane: WorkbenchPane) => void;
  kept?: boolean;
  tabItems?: readonly SurfaceHeaderItem[];
}) {
  const contribution = resolvePaneContribution(pane);
  const Icon = paneTabIcon(contribution?.id, contribution?.Icon);
  const TabMark = contribution?.TabMark;
  const TabStatus = contribution?.TabStatus;
  const fallback = Icon ? (
    <Icon aria-hidden="true" className="lens-shell-glyph-sm u-shrink-0 lens-tab-glyph" data-swap="false" />
  ) : null;
  const closable = pane.closable !== false;
  return (
    <span className="lens-header-pane-tab-label">
      {TabMark ? <TabMark pane={pane} fallback={fallback} /> : fallback}
      <span className="u-truncate">{pane.title}</span>
      {tabItems.length > 0
        ? tabItems.map((item) => (
            <ItemView key={item.id} item={item} compact />
          ))
        : TabStatus ? <TabStatus pane={pane} /> : null}
      {kept ? (
        <Pin aria-label="Kept open" className="lens-tab-kept u-shrink-0" />
      ) : null}
      {closable ? (
        <span
          role="button"
          tabIndex={-1}
          aria-label={`Close ${pane.title}`}
          title={`Close ${pane.title}`}
          className="lens-tab-close u-center u-shrink-0"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onClose(pane);
          }}
        >
          <X className="lens-shell-glyph-sm" />
        </span>
      ) : null}
    </span>
  );
}

function paneTabIcon(
  contributionId: string | undefined,
  fallback: ComponentType<SVGProps<SVGSVGElement>> | undefined,
) {
  if (contributionId === FILES_SURFACE_ID) return FileText;
  if (contributionId === "context_explorer") return PanelRight;
  return fallback;
}
