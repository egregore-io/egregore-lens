/**
 * The ONE frame around a surface, in every placement except the left rail
 * (docs/contracts/surface-frame.md). It provides the frame context the
 * surface declares its header into, draws the row (or leaves it to the right
 * rail's strip seat when the surface is alone in the rail) and the body.
 * Work-area panes always draw their own row.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";
import {
  WholeScreenRightDrawer,
  WholeScreenRightToggle,
  useSurfaceRightState,
  useSurfaceRightTabs,
} from "@/ui/workbench/wholeScreen";
import {
  SurfaceFrameContext,
  useSurfaceHeaderDeclaration,
  type SurfacePlacement,
} from "./surfaceHeader";
import { surfaceFrameActions, surfaceFrameMenuActions, type SurfaceFramePolicyInput } from "./surfaceFrameActions";
import { isCornerRow, SurfaceFrameRow } from "./SurfaceFrameRow";

export type SurfaceFramePanel = Readonly<{
  id: string;
  active: boolean;
  /** When true, marks the panel inert even while visually standing in for a newer active label. */
  inert?: boolean;
  bodyClassName?: string;
  bodyStyle?: CSSProperties;
  content: ReactNode;
}>;

export type SurfaceFrameProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  /** The store key: the surface id (or a frame-local id for a non-layout surface). */
  frameKey: string;
  placement: SurfacePlacement;
  title: string;
  defaultMark?: ReactNode;
  /** Builds the policy input from the live declaration (handlers, link, keep-open). */
  policy: (decl: ReturnType<typeof useSurfaceHeaderDeclaration>) => SurfaceFramePolicyInput;
  /** "header": the row is drawn by the rail strip seat, not here. */
  seat?: "tile" | "header";
  /** True only when the surface body sits directly beneath the floating global
   *  app header without an enclosing frame row or body offset. */
  underAppHeader?: boolean;
  /** Props for the row (drag handlers on an overlay). */
  rowProps?: HTMLAttributes<HTMLElement>;
  generalAlwaysVisible?: boolean;
  bodyClassName?: string;
  bodyStyle?: CSSProperties;
  /** Optional chrome rendered inside the frame section outside the scroll body (e.g., floating resize handles). */
  frameOverlay?: ReactNode;
  /** True when this frame is currently hosting an eligible whole-screen surface (enables right drawer + bar toggle). */
  wholeScreen?: boolean;
  /** rail pair: Swap and × on the companion's row, before the capsule. */
  companionControls?: ReactNode;
  /** desktop work-area tabs occupy the frame identity slot. */
  tabStrip?: ReactNode;
  /** Drawn in the row when the surface declares no identity of its own. */
  identityFallback?: ReactNode;
  /** Drawn in the row's tools when the surface declares no header. */
  extraTools?: ReactNode;
  /** A page alone that shows its own name (see SurfaceFrameRow). */
  quietRow?: boolean;
  /** Drawn just before the row's corner capsule (the chat's Brief button). */
  beforeCapsule?: ReactNode;
  /**
   * Optional bounded keep-warm panels for tabbed panes. Panels stay in
   * stable insertion order with per-panel SurfaceFrameContext; inactive warm
   * panels are hidden and inert while preserving React state and scroll offsets.
   */
  warmPanels?: readonly SurfaceFramePanel[];
  children?: ReactNode;
};

const MAX_SAVED_SCROLL_CONTAINERS = 64;

function SurfaceWarmPanel({
  panel,
  placement,
  underAppHeader,
  defaultBodyClassName,
  defaultBodyStyle,
}: {
  panel: SurfaceFramePanel;
  placement: SurfacePlacement;
  underAppHeader: boolean;
  defaultBodyClassName?: string;
  defaultBodyStyle?: CSSProperties;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const savedScrollsRef = useRef<Map<HTMLElement, { top: number; left: number }>>(new Map());
  const wasActiveRef = useRef(panel.active);
  const context = useMemo(
    () => ({ key: panel.id, placement, underAppHeader }),
    [panel.id, placement, underAppHeader],
  );

  // Track live scroll positions while active so display:none on tab switch
  // never loses scrollTop/scrollLeft in Chromium (Rule 4: State survives).
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const nextInert = !panel.active || panel.inert === true;
    if (el.inert !== nextInert) {
      el.inert = nextInert;
    }
    if (panel.active) {
      if (!wasActiveRef.current && savedScrollsRef.current.size > 0) {
        for (const [node, pos] of savedScrollsRef.current.entries()) {
          if (node.isConnected) {
            node.scrollTop = pos.top;
            node.scrollLeft = pos.left;
          } else {
            savedScrollsRef.current.delete(node);
          }
        }
      }
      wasActiveRef.current = true;
      const record = (node: HTMLElement) => {
        const map = savedScrollsRef.current;
        if (node.scrollTop === 0 && node.scrollLeft === 0) {
          map.delete(node);
          return;
        }
        map.delete(node);
        map.set(node, { top: node.scrollTop, left: node.scrollLeft });
        while (map.size > MAX_SAVED_SCROLL_CONTAINERS) {
          const oldest = map.keys().next().value;
          if (!oldest) break;
          map.delete(oldest);
        }
      };
      const onScroll = (event: Event) => {
        if (event.target instanceof HTMLElement && el.contains(event.target)) {
          record(event.target);
        }
      };
      el.addEventListener("scroll", onScroll, { capture: true, passive: true });
      return () => {
        el.removeEventListener("scroll", onScroll, true);
        // Capture programmatic scrollTop writes (e.g. direct scrollTop = N) only
        // when still visible — reading scrollTop after hidden=true forces a full
        // synchronous layout recalc on every tab/chat switch.
        if (!el.hidden && (el.scrollTop > 0 || el.scrollLeft > 0)) {
          record(el);
        }
      };
    }

    // Transitioned active -> warm: blur focus inside the hidden panel so
    // keyboard shortcuts never target an off-screen tab.
    wasActiveRef.current = false;
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      el.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
    return undefined;
  }, [panel.active, panel.inert]);

  // Guard against external `aria-hidden` managers (e.g. a closing Radix
  // context menu whose `hideOthers` cleanup runs in a later commit after this
  // panel became warm and strips `aria-hidden`). Observing only `aria-hidden`
  // on this element while inactive has negligible cost and keeps hidden warm
  // panels deterministically `aria-hidden="true"`.
  useEffect(() => {
    const el = panelRef.current;
    if (!el || panel.active) return undefined;
    const enforce = () => {
      if (el.getAttribute("aria-hidden") !== "true") {
        el.setAttribute("aria-hidden", "true");
      }
    };
    enforce();
    if (typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(enforce);
    observer.observe(el, { attributes: true, attributeFilter: ["aria-hidden"] });
    return () => observer.disconnect();
  }, [panel.active]);

  return (
    <SurfaceFrameContext.Provider value={context}>
      <div
        ref={panelRef}
        className={cn(
          panel.active ? "lens-surface-frame-body" : "lens-surface-frame-body-warm",
          panel.bodyClassName ?? defaultBodyClassName,
        )}
        style={panel.bodyStyle ?? defaultBodyStyle}
        data-lens-opening-pane={panel.active ? "" : undefined}
        data-warm-panel={panel.active ? "active" : "warm"}
        data-surface-panel-id={panel.id}
        hidden={!panel.active || undefined}
        aria-hidden={!panel.active || undefined}
      >
        {panel.content}
      </div>
    </SurfaceFrameContext.Provider>
  );
}

export function SurfaceFrame({
  frameKey,
  placement,
  title,
  defaultMark,
  policy,
  seat = "tile",
  underAppHeader = false,
  rowProps,
  generalAlwaysVisible,
  bodyClassName,
  bodyStyle,
  frameOverlay,
  wholeScreen = false,
  companionControls,
  tabStrip,
  identityFallback,
  extraTools,
  beforeCapsule,
  quietRow,
  warmPanels,
  className,
  children,
  ...sectionProps
}: SurfaceFrameProps) {
  const decl = useSurfaceHeaderDeclaration(frameKey);
  const context = useMemo(
    () => ({ key: frameKey, placement, underAppHeader }),
    [frameKey, placement, underAppHeader],
  );
  const input = policy(decl);
  const actions = surfaceFrameActions(input);
  const menuActions = surfaceFrameMenuActions(input);
  const expand = actions.find((action) => action.id === "expand" && action.enabled);
  const rightTabs = useSurfaceRightTabs(wholeScreen ? frameKey : null);
  const rightState = useSurfaceRightState(wholeScreen ? frameKey : null);
  const hasRightDrawer =
    wholeScreen && (rightTabs.length > 0 || Boolean(rightState.dockedChat));
  const rightToggle = hasRightDrawer ? <WholeScreenRightToggle owner={frameKey} /> : null;
  const combinedBeforeCapsule =
    rightToggle && beforeCapsule ? (
      <>
        {beforeCapsule}
        {rightToggle}
      </>
    ) : (
      rightToggle ?? beforeCapsule
    );
  const bodyNode = warmPanels ? (
    warmPanels.map((panel) => (
      <SurfaceWarmPanel
        key={panel.id}
        panel={panel}
        placement={placement}
        underAppHeader={underAppHeader}
        defaultBodyClassName={bodyClassName}
        defaultBodyStyle={bodyStyle}
      />
    ))
  ) : (
    <div
      key={frameKey}
      data-lens-opening-pane=""
      className={cn("lens-surface-frame-body", bodyClassName)}
      style={bodyStyle}
    >
      {children}
    </div>
  );
  return (
    <SurfaceFrameContext.Provider value={context}>
      <section
        className={cn("lens-surface-frame", className)}
        data-surface-frame={placement}
        data-frame-shortcut-owner={frameKey}
        data-frame-seat={seat}
        data-whole-screen={wholeScreen ? "true" : undefined}
        data-corner-controls={seat === "tile" && isCornerRow({ quiet: quietRow, decl, tabStrip, identityFallback }) ? "" : undefined}
        {...sectionProps}
      >
        {seat === "tile" ? (
          <SurfaceFrameRow
            tabStrip={tabStrip}
            surfaceId={frameKey}
            placement={placement}
            title={title}
            defaultMark={defaultMark}
            decl={decl}
            actions={actions}
            menuActions={menuActions}
            generalAlwaysVisible={generalAlwaysVisible}
            onTitleDoubleClick={expand ? () => expand.run() : undefined}
            companionControls={companionControls}
            identityFallback={identityFallback}
            extraTools={decl ? undefined : extraTools}
            beforeCapsule={combinedBeforeCapsule}
            quiet={quietRow}
            {...rowProps}
          />
        ) : null}
        {bodyNode}
        {hasRightDrawer ? <WholeScreenRightDrawer owner={frameKey} /> : null}
        {frameOverlay}
      </section>
    </SurfaceFrameContext.Provider>
  );
}
