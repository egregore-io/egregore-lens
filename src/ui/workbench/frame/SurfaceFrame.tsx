/**
 * The ONE frame around a surface, in every placement except the left rail
 * (docs/contracts/surface-frame.md). It provides the frame context the
 * surface declares its header into, draws the row (or leaves it to the right
 * rail's strip seat when the surface is alone in the rail) and the body.
 * Work-area panes always draw their own row (T-910).
 */
import {
  useMemo,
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
  /** v23 rail pair: Swap and × on the companion's row, before the capsule. */
  companionControls?: ReactNode;
  /** T-1460: desktop work-area tabs occupy the frame identity slot. */
  tabStrip?: ReactNode;
  /** Drawn in the row when the surface declares no identity of its own. */
  identityFallback?: ReactNode;
  /** Drawn in the row's tools when the surface declares no header. */
  extraTools?: ReactNode;
  /** Drawn just before the row's corner capsule (the chat's Brief button). */
  beforeCapsule?: ReactNode;
  children: ReactNode;
};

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
  companionControls,
  tabStrip,
  identityFallback,
  extraTools,
  beforeCapsule,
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
  return (
    <SurfaceFrameContext.Provider value={context}>
      <section
        className={cn("lens-surface-frame", className)}
        data-surface-frame={placement}
        data-frame-shortcut-owner={frameKey}
        data-frame-seat={seat}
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
            beforeCapsule={beforeCapsule}
            {...rowProps}
          />
        ) : null}
        <div
          key={frameKey}
          className={cn("lens-surface-frame-body", bodyClassName)}
          style={bodyStyle}
        >
          {children}
        </div>
        {frameOverlay}
      </section>
    </SurfaceFrameContext.Provider>
  );
}
