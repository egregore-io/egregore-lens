import type { SurfaceRenderProps } from "@/lib/surfaces";
import { ReactExplorerSurface } from "./ReactExplorerSurface";

export function ExplorerSurface({
  active: _active = true,
}: Partial<SurfaceRenderProps> = {}) {
  return <ReactExplorerSurface />;
}
