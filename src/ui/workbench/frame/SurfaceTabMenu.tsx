/**
 * A right-rail tab's right-click menu: the same rows as the frame's ⋯ menu,
 * from the same action list (one list, two doors). Double-clicking the tab
 * keeps it open (the menu's "Keep tab open" row).
 *
 * Right-click targeting is resolved strictly against the visible tab under the
 * pointer (clipped against the horizontal strip viewport and verified with
 * `elementFromPoint` when layout geometry exists) so clipped/scrolled-off tabs
 * or stale triggers can never open another tab's menu.
 */
import {
  cloneElement,
  isValidElement,
  useState,
  type MouseEvent,
  type ReactElement,
  type RefObject,
} from "react";
import type { LayoutPort } from "@/ports";
import { ContextMenu, ContextMenuTrigger } from "@/ui/design/primitives";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { SurfaceFrameContextMenuContent } from "./SurfaceFrameRow";
import { surfaceFrameActions, surfaceFrameMenuActions } from "./surfaceFrameActions";
import { placementOfTiledSurface, surfaceFramePolicyFor } from "./surfaceFrameLayout";
import { useSurfaceHeaderDeclaration } from "./surfaceHeader";

const RAIL_TAB_SELECTOR = '[role="tab"][data-pane-tab-id]:not([aria-label="Session"])';

function rectHasSize(rect: DOMRect | DOMRectReadOnly): boolean {
  return rect.width > 0 && rect.height > 0;
}

function visibleTabBounds(
  tabEl: HTMLElement,
  stripEl: HTMLElement | null,
): { left: number; right: number; top: number; bottom: number } | null {
  const tabRect = tabEl.getBoundingClientRect();
  if (!rectHasSize(tabRect)) return null;
  let left = tabRect.left;
  let right = tabRect.right;
  let top = tabRect.top;
  let bottom = tabRect.bottom;
  if (stripEl) {
    const stripRect = stripEl.getBoundingClientRect();
    if (rectHasSize(stripRect)) {
      left = Math.max(left, stripRect.left);
      right = Math.min(right, stripRect.right);
      top = Math.max(top, stripRect.top);
      bottom = Math.min(bottom, stripRect.bottom);
    }
  } else {
    let ancestor = tabEl.parentElement;
    while (ancestor) {
      const style = ancestor.ownerDocument.defaultView?.getComputedStyle(ancestor);
      const overflow = `${style?.overflowX ?? ""} ${style?.overflowY ?? ""}`;
      if (/(hidden|clip|scroll|auto)/.test(overflow)) {
        const ancestorRect = ancestor.getBoundingClientRect();
        if (rectHasSize(ancestorRect)) {
          left = Math.max(left, ancestorRect.left);
          right = Math.min(right, ancestorRect.right);
          top = Math.max(top, ancestorRect.top);
          bottom = Math.min(bottom, ancestorRect.bottom);
        }
      }
      ancestor = ancestor.parentElement;
    }
  }
  if (right <= left || bottom <= top) return null;
  return { left, right, top, bottom };
}

function hitMatchesTab(
  tabEl: HTMLElement,
  clientX: number,
  clientY: number,
  targetEl: Element | null,
): boolean {
  const targetTab = targetEl?.closest('[role="tab"]');
  if (targetTab && targetTab !== tabEl) return false;
  const ownerDoc = tabEl.ownerDocument;
  if (typeof ownerDoc.elementFromPoint === "function") {
    const hit = ownerDoc.elementFromPoint(clientX, clientY);
    if (hit && !tabEl.contains(hit)) return false;
  }
  return true;
}

function isTabUnderContextPointer(
  tabEl: HTMLElement,
  stripEl: HTMLElement | null,
  clientX: number,
  clientY: number,
  targetEl: Element | null,
): boolean {
  const bounds = visibleTabBounds(tabEl, stripEl);
  if (!bounds) return false;
  if (clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom) {
    return false;
  }
  return hitMatchesTab(tabEl, clientX, clientY, targetEl);
}

/**
 * Resolve which right-rail surface tab owns a `contextmenu` event inside the
 * strip. Returns `null` for non-tab controls (`Session`, `+`, empty space),
 * clipped/scrolled-off tabs, or mismatched pointer hits.
 */
export function resolveStripTabSurfaceAtContextEvent(
  event: Pick<MouseEvent<HTMLElement>, "clientX" | "clientY" | "target">,
  stripEl: HTMLElement | null,
  surfaces: readonly SurfaceInstance[],
  disabled = false,
): SurfaceInstance | null {
  if (disabled || !stripEl) return null;
  const targetEl = event.target instanceof Element ? event.target : null;
  const tabs = Array.from(stripEl.querySelectorAll<HTMLElement>(RAIL_TAB_SELECTOR));
  const stripRect = stripEl.getBoundingClientRect();
  const hasPointerCoords = event.clientX !== 0 || event.clientY !== 0;
  const hasStripLayout = rectHasSize(stripRect);

  // What lies under the pointer is the answer. A theme may draw its tabs outside the box of the strip.
  const pressed = targetEl?.closest<HTMLElement>(RAIL_TAB_SELECTOR);
  if (hasPointerCoords && pressed && stripEl.contains(pressed) &&
    pressed.contains(pressed.ownerDocument.elementFromPoint?.(event.clientX, event.clientY) ?? null)) {
    return surfaces.find((surface) => surface.id === pressed.dataset.paneTabId) ?? null;
  }

  if (hasPointerCoords && hasStripLayout) {
    if (
      event.clientX < stripRect.left ||
      event.clientX > stripRect.right ||
      event.clientY < stripRect.top ||
      event.clientY > stripRect.bottom
    ) {
      return null;
    }
    const candidates = tabs.filter((tabEl) =>
      isTabUnderContextPointer(tabEl, stripEl, event.clientX, event.clientY, targetEl),
    );
    const matched =
      (targetEl ? candidates.find((tabEl) => tabEl.contains(targetEl)) : undefined) ??
      candidates[0];
    const id = matched?.dataset.paneTabId;
    return id ? (surfaces.find((surface) => surface.id === id) ?? null) : null;
  }

  if (!targetEl) return null;
  const tabEl = targetEl.closest<HTMLElement>(RAIL_TAB_SELECTOR);
  if (!tabEl || !stripEl.contains(tabEl)) return null;
  if (hasStripLayout && rectHasSize(tabEl.getBoundingClientRect()) && !visibleTabBounds(tabEl, stripEl)) {
    return null;
  }
  const id = tabEl.dataset.paneTabId;
  return id ? (surfaces.find((surface) => surface.id === id) ?? null) : null;
}

function isStandaloneTabTargetForContextEvent(
  event: Pick<MouseEvent<HTMLElement>, "clientX" | "clientY" | "target">,
  tabEl: HTMLElement,
): boolean {
  const targetEl = event.target instanceof Element ? event.target : null;
  if (targetEl && !tabEl.contains(targetEl)) return false;
  const tabRect = tabEl.getBoundingClientRect();
  const hasPointerCoords = event.clientX !== 0 || event.clientY !== 0;
  if (hasPointerCoords && rectHasSize(tabRect)) {
    return isTabUnderContextPointer(tabEl, null, event.clientX, event.clientY, targetEl);
  }
  if (rectHasSize(tabRect) && !visibleTabBounds(tabEl, null)) {
    return false;
  }
  return true;
}

export function useRailTabKeepOpen(surface: SurfaceInstance | undefined, port: LayoutPort | undefined) {
  const decl = useSurfaceHeaderDeclaration(surface?.id ?? "");
  if (!surface || !port) return null;
  const input = surfaceFramePolicyFor({ port, surface, placement: placementOfTiledSurface(port, surface.id) ?? "rail", decl });
  return surfaceFrameActions(input).find((action) => action.id === "keep-open") ?? null;
}

function RailSurfaceContextMenuContent({
  surface,
  port,
}: {
  surface: SurfaceInstance;
  port: LayoutPort;
}) {
  const decl = useSurfaceHeaderDeclaration(surface.id);
  // the header and the move items read ONE placement, from the
  // layout (a strip's tab may sit in main, a split or the rail).
  const placement = placementOfTiledSurface(port, surface.id) ?? "rail";
  const input = surfaceFramePolicyFor({ port, surface, placement, decl });
  const menuActions = surfaceFrameMenuActions(input);
  return (
    <SurfaceFrameContextMenuContent
      surfaceId={surface.id}
      title={decl?.identity?.title ?? surface.title}
      actions={menuActions}
      items={decl?.items}
    />
  );
}

/**
 * Strip-level right-rail context menu: ONE Radix `<ContextMenu>` around the tab
 * strip that resolves the exact visible tab under the pointer when opened.
 */
export function SurfaceTabStripMenu({
  surfaces,
  port,
  disabled = false,
  stripRef,
  children,
}: {
  surfaces: readonly SurfaceInstance[];
  port?: LayoutPort;
  disabled?: boolean;
  stripRef: RefObject<HTMLDivElement | null>;
  children: ReactElement<{ onContextMenu?: (event: MouseEvent<HTMLElement>) => void }>;
}) {
  const [menuSurfaceId, setMenuSurfaceId] = useState<string | null>(null);
  const menuSurface =
    menuSurfaceId && !disabled && port
      ? (surfaces.find((candidate) => candidate.id === menuSurfaceId) ?? null)
      : null;
  // The tab left while its menu was open: should it come back, its menu does not.
  if (menuSurfaceId && !menuSurface) setMenuSurfaceId(null);

  const trigger = isValidElement(children)
    ? cloneElement(children, {
        onContextMenu: (event: MouseEvent<HTMLElement>) => {
          children.props.onContextMenu?.(event);
          if (event.defaultPrevented) return;
          const resolved = resolveStripTabSurfaceAtContextEvent(
            event,
            stripRef.current,
            surfaces,
            disabled || !port,
          );
          if (!resolved) {
            event.preventDefault();
            setMenuSurfaceId(null);
            return;
          }
          setMenuSurfaceId(resolved.id);
        },
      })
    : children;

  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (!open) setMenuSurfaceId(null);
      }}
    >
      <ContextMenuTrigger asChild disabled={disabled || !port}>
        {trigger}
      </ContextMenuTrigger>
      {menuSurface && port ? (
        <RailSurfaceContextMenuContent surface={menuSurface} port={port} />
      ) : null}
    </ContextMenu>
  );
}

export function SurfaceTabMenu({
  surface,
  port,
  children,
}: {
  surface: SurfaceInstance;
  port: LayoutPort;
  children: ReactElement<{
    onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
    onDoubleClick?: (event: MouseEvent) => void;
  }>;
}) {
  const keepOpen = useRailTabKeepOpen(surface, port);
  const trigger = isValidElement(children)
    ? cloneElement(children, {
        onContextMenu: (event: MouseEvent<HTMLElement>) => {
          children.props.onContextMenu?.(event);
          if (event.defaultPrevented) return;
          if (!isStandaloneTabTargetForContextEvent(event, event.currentTarget)) {
            event.preventDefault();
          }
        },
        onDoubleClick: (event: MouseEvent) => {
          children.props.onDoubleClick?.(event);
          if (keepOpen?.enabled) keepOpen.run();
        },
      })
    : children;
  return (
    <ContextMenu key={surface.id}>
      <ContextMenuTrigger asChild data-frame-shortcut-owner={surface.id}>
        {trigger}
      </ContextMenuTrigger>
      <RailSurfaceContextMenuContent surface={surface} port={port} />
    </ContextMenu>
  );
}
