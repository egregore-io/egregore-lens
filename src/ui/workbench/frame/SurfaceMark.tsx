import { useCallback, useMemo, useSyncExternalStore, type ComponentType } from "react";
import { Blocks } from "lucide-react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import {
  paneContributionIdForPane,
  resolvePaneContribution,
  subscribePaneContribution,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";

type MarkIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;

/** The frame's default mark: the surface's registered contribution icon. */
export function SurfaceMark({ surface }: { surface: SurfaceInstance }) {
  const pane = useMemo(() => {
    try {
      return surfaceToPane(surface, false);
    } catch {
      return null;
    }
  }, [surface]);
  const paneId = pane ? paneContributionIdForPane(pane) : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      paneId ? subscribePaneContribution(paneId, listener) : () => {},
    [paneId],
  );
  const getSnapshot = useCallback(
    () => (pane ? resolvePaneContribution(pane) ?? null : null),
    [pane],
  );
  const contribution = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const Mark = (contribution?.Icon as MarkIcon | undefined) ?? Blocks;
  return <Mark className="lens-surface-frame-mark-icon" aria-hidden="true" />;
}
