import { useRailShell } from "@/stores/workbench/railShell";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useSurfaceAsksToGrow } from "./surfaceHeader";

/** The window has a right rail for a pane to grow out of. */
export function useRoomToGrow(): boolean {
  const phone = usePhoneLayout();
  const narrow = useRailShell().narrow === true;
  return !phone && !narrow;
}

/** The surface asked for two sizes and there is room for them. */
export function useGrowsInPlace(surfaceId: string | null | undefined): boolean {
  const asked = useSurfaceAsksToGrow(surfaceId);
  return useRoomToGrow() && asked;
}
