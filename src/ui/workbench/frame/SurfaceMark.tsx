import type { ComponentType } from "react";
import { Blocks } from "lucide-react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { resolvePaneContribution } from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";

type MarkIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;

/** The frame's default mark: the surface's registered contribution icon. */
export function SurfaceMark({ surface }: { surface: SurfaceInstance }) {
  let Icon: MarkIcon | undefined;
  try {
    Icon = resolvePaneContribution(surfaceToPane(surface, false))?.Icon as MarkIcon | undefined;
  } catch {
    Icon = undefined;
  }
  const Mark = Icon ?? Blocks;
  return <Mark className="lens-surface-frame-mark-icon" aria-hidden="true" />;
}
