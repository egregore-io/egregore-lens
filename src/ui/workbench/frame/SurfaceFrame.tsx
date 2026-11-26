/**
 * The ONE frame around a surface, in every placement except the left rail
 * (docs/contracts/surface-frame.md). It provides the frame context the
 * surface declares its header into, draws the row (or leaves it to the app
 * header seat when the surface is alone in main) and the body.
 */
import {
  useMemo,
  useSyncExternalStore,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";
import {
  SurfaceFrameContext,
  useSurfaceHeaderDeclaration,
  type SurfacePlacement,
} from "./surfaceHeader";
import { surfaceFrameActions, surfaceFrameMenuActions, type SurfaceFramePolicyInput } from "./surfaceFrameActions";
import { SurfaceFrameRow } from "./SurfaceFrameRow";

// --- Pane hover, for a row seated outside its pane (the app header seat) ----

let hoveredSurface: string | null = null;
const hoverListeners = new Set<() => void>();

function setHoveredSurface(next: string | null) {
  if (hoveredSurface === next) return;
  hoveredSurface = next;
  for (const listener of [...hoverListeners]) listener();
}

export function useSurfacePaneHovered(surfaceId: string | null | undefined): boolean {
  const current = useSyncExternalStore(
    (listener) => {
      hoverListeners.add(listener);
      return () => void hoverListeners.delete(listener);
    },
    () => hoveredSurface,
    () => hoveredSurface,
  );
  return surfaceId != null && current === surfaceId;
}

export type SurfaceFrameProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  /** The store key: the surface id (or a frame-local id for a non-layout surface). */
  frameKey: string;
  placement: SurfacePlacement;
  title: string;
  defaultMark?: ReactNode;
  /** Builds the policy input from the live declaration (handlers, link, keep-open). */
  policy: (decl: ReturnType<typeof useSurfaceHeaderDeclaration>) => SurfaceFramePolicyInput;
  /** "header": the row is drawn by the app header seat, not here. */
  seat?: "tile" | "header";
  /** Props for the row (drag handlers on an overlay). */
  rowProps?: HTMLAttributes<HTMLElement>;
  generalAlwaysVisible?: boolean;
  bodyClassName?: string;
  bodyStyle?: CSSProperties;
  children: ReactNode;
};

export function SurfaceFrame({
  frameKey,
  placement,
  title,
  defaultMark,
  policy,
  seat = "tile",
  rowProps,
  generalAlwaysVisible,
  bodyClassName,
  bodyStyle,
  className,
  children,
  ...sectionProps
}: SurfaceFrameProps) {
  const decl = useSurfaceHeaderDeclaration(frameKey);
  const context = useMemo(() => ({ key: frameKey, placement }), [frameKey, placement]);
  const input = policy(decl);
  const actions = surfaceFrameActions(input);
  const menuActions = surfaceFrameMenuActions(input);
  const expand = actions.find((action) => action.id === "expand" && action.enabled);
  return (
    <SurfaceFrameContext.Provider value={context}>
      <section
        className={cn("lens-surface-frame", className)}
        data-surface-frame={placement}
        data-frame-shortcut-owner={frameKey}
        data-frame-seat={seat}
        onMouseEnter={seat === "header" ? () => setHoveredSurface(frameKey) : undefined}
        onMouseLeave={seat === "header" ? () => setHoveredSurface(null) : undefined}
        {...sectionProps}
      >
        {seat === "tile" ? (
          <SurfaceFrameRow
            surfaceId={frameKey}
            placement={placement}
            title={title}
            defaultMark={defaultMark}
            decl={decl}
            actions={actions}
            menuActions={menuActions}
            generalAlwaysVisible={generalAlwaysVisible}
            onTitleDoubleClick={expand ? () => expand.run() : undefined}
            {...rowProps}
          />
        ) : null}
        <div className={cn("lens-surface-frame-body", bodyClassName)} style={bodyStyle}>
          {children}
        </div>
      </section>
    </SurfaceFrameContext.Provider>
  );
}
