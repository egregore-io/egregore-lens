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
  useCallback,
  useMemo,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
  type SVGProps,
} from "react";
import { FileText, PanelRight, Pin, X } from "lucide-react";
import type { LayoutPort } from "@/ports";
import { Button, type ButtonProps } from "@/ui/design/primitives";
import { paneTabShortcutTarget } from "@/ui/design/patterns/navigation/tabShortcuts";
import {
  paneContributionIdForPane,
  resolvePaneContribution,
  subscribePaneContribution,
  type SurfaceInstance,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useRailShell } from "@/stores/workbench/railShell";
import { useCanTakeWholeScreen } from "@/ui/workbench/wholeScreen";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { SurfaceMark } from "./SurfaceMark";
import { useSurfaceHeaderDeclaration } from "./surfaceHeader";
import { ItemView } from "./SurfaceFrameRow";
import { useRailTabKeepOpen } from "./SurfaceTabMenu";
import "../layout/paneTabs.css";

export type PaneTabButtonProps = Omit<ButtonProps, "onSelect" | "children"> & {
  label: string;
  isActive: boolean;
  /** The strip is window chrome (exclusive occupant): no tab semantics. */
  exclusive?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  closable?: boolean;
  closeLabel?: string;
  closeTitle?: string;
  onSelect: () => void;
  onClose?: () => void;
};

/**
 * Shared tab button used for regular panes, whole-screen own tool tabs, and
 * the docked corner chat so every tab in the strip shares one layout, height,
 * active treatment, and close affordance.
 */
export const PaneTabButton = forwardRef<HTMLButtonElement, PaneTabButtonProps>(
  function PaneTabButton(
    {
      label,
      isActive,
      exclusive = false,
      leading,
      trailing,
      closable = true,
      closeLabel,
      closeTitle,
      onSelect,
      onClose,
      onKeyDown,
      size = "xs",
      ...buttonProps
    },
    ref,
  ) {
    const resolvedCloseLabel = closeLabel ?? `Close ${label}`;
    const resolvedCloseTitle = closeTitle ?? resolvedCloseLabel;
    return (
      <Button
        {...buttonProps}
        size={size}
        ref={ref}
        aria-selected={exclusive ? undefined : isActive}
        data-active={isActive ? "true" : undefined}
        onClick={onSelect}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (
            !event.defaultPrevented &&
            closable &&
            onClose &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            (event.key === "Delete" || event.key === "Backspace")
          ) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
        role={exclusive ? undefined : "tab"}
        variant={isActive ? "primary" : "ghost"}
      >
        <span className="lens-header-pane-tab-label">
          {leading}
          <span className="u-truncate">{label}</span>
          {trailing}
          {closable && onClose ? (
            <span
              role="button"
              tabIndex={-1}
              aria-label={resolvedCloseLabel}
              title={resolvedCloseTitle}
              className="lens-tab-close u-center u-shrink-0"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onClose();
              }}
            >
              <X className="lens-shell-glyph-sm" />
            </span>
          ) : null}
        </span>
      </Button>
    );
  },
);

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
  const paneContributionId = paneContributionIdForPane(pane);
  const subscribeContribution = useCallback(
    (listener: () => void) =>
      subscribePaneContribution(paneContributionId, listener),
    [paneContributionId],
  );
  const getContributionSnapshot = useCallback(
    () => resolvePaneContribution(pane) ?? null,
    [pane],
  );
  const contribution = useSyncExternalStore(
    subscribeContribution,
    getContributionSnapshot,
    getContributionSnapshot,
  );
  const phone = usePhoneLayout();
  const railShell = useRailShell();
  const wholeScreenEligible = useCanTakeWholeScreen(surface);
  const wholeScreen = Boolean(
    surface &&
      port?.state.maximized?.surfaceId === surface.id &&
      !phone &&
      railShell.narrow !== true &&
      wholeScreenEligible,
  );
  const identityTitle = decl?.identity?.title?.trim() ?? "";
  const identityCrumb = decl?.identity?.crumb?.trim() ?? "";
  const displayTitle = wholeScreen && identityTitle ? identityTitle : pane.title;
  const tabTooltip =
    wholeScreen && identityTitle
      ? identityCrumb
        ? `${identityTitle} · ${identityCrumb}`
        : identityTitle
      : buttonProps.title;
  const kept = decl?.keepOpen?.kept === true;
  // story 2: what the surface marks for its tab (a chat's presence dot),
  // drawn exactly as its own row draws it.
  const tabItems = decl?.items?.filter((item) => item.tab) ?? [];

  const Icon = paneTabIcon(contribution?.id, contribution?.Icon);
  const TabMark = contribution?.TabMark;
  const TabStatus = contribution?.TabStatus;
  const TabSign = contribution?.TabSign;
  const fallback = Icon ? (
    <Icon aria-hidden="true" className="lens-shell-glyph-sm u-shrink-0 lens-tab-glyph" data-swap="false" />
  ) : null;
  const leading = <>{TabSign ? <span className="lens-tab-sign"><TabSign params={pane.params ?? NO_PARAMS} /></span> : null}{TabMark ? <TabMark pane={pane} fallback={fallback} /> : fallback}</>;
  const trailing = (
    <>
      {tabItems.length > 0
        ? tabItems.map((item) => (
            <ItemView key={item.id} item={item} compact />
          ))
        : TabStatus ? <TabStatus pane={pane} /> : null}
      {kept ? (
        <Pin aria-label="Kept open" className="lens-tab-kept u-shrink-0" />
      ) : null}
    </>
  );

  const renderButton = (resolvedTitle: string, resolvedTooltip: string | undefined) => (
    <PaneTabButton
      {...buttonProps}
      title={resolvedTooltip}
      ref={ref}
      {...paneTabShortcutTarget(pane.surfaceId ?? pane.id)}
      data-frame-shortcut-owner={surface?.id ?? pane.surfaceId ?? pane.id}
      data-drag-tab={exclusive ? undefined : surface?.id ?? pane.surfaceId ?? pane.id}
      data-tab-of={tabOf(surface)}
      data-whole-screen-tab={wholeScreen ? "true" : undefined}
      exclusive={exclusive}
      isActive={isActive}
      label={resolvedTitle}
      leading={leading}
      trailing={trailing}
      closable={pane.closable !== false}
      onSelect={() => onSelect(pane.id)}
      onClose={() => onClose(pane)}
      onDoubleClick={(event) => {
        if (keepOpen?.enabled) keepOpen.run();
        else buttonProps.onDoubleClick?.(event);
      }}
    />
  );

  const TabTitle = wholeScreen && !identityTitle ? contribution?.TabTitle : undefined;
  if (TabTitle) {
    return (
      <TabTitle pane={pane} fallbackTitle={pane.title} fallbackTooltip={buttonProps.title}>
        {({ title, tooltip }) => renderButton(title, tooltip)}
      </TabTitle>
    );
  }
  return renderButton(displayTitle, tabTooltip);
});

const NO_PARAMS = {};

/** The place that something open belongs to, for the themes: each may give it a colour. */
export const tabOf = (surface: SurfaceInstance | undefined) => surface?.extensionId ? `${surface.extensionId}/${surface.extensionSurfaceId ?? ""}` : surface?.kind;

/** What stands before the name of a tab, also where only its name has room. */
export function TabSignOf({ surface }: { surface: SurfaceInstance }) {
  const pane = useMemo(() => surfaceToPane(surface, false), [surface]);
  const contribution = resolvePaneContribution(pane), Mark = contribution?.TabMark, Sign = contribution?.TabSign, icon = <SurfaceMark surface={surface} />;
  return <span className="lens-tab-sign-of" data-tab-of={tabOf(surface)}>
    {Sign ? <span className="lens-tab-sign"><Sign params={pane.params ?? NO_PARAMS} /></span> : null}
    {Mark ? <Mark pane={pane} fallback={icon} /> : icon}
  </span>;
}

function paneTabIcon(
  contributionId: string | undefined,
  fallback: ComponentType<SVGProps<SVGSVGElement>> | undefined,
) {
  if (contributionId === FILES_SURFACE_ID) return FileText;
  if (contributionId === "context_explorer") return PanelRight;
  return fallback;
}
