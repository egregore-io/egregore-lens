import type { ReactNode } from "react";
import type {
  RegionId,
  SurfaceClosePolicy,
  SurfaceInstance,
  SurfaceKind,
} from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// Surface registry contract. Features contribute surfaces; the generic renderer
// never imports them directly. The resolver looks up a contribution by kind and
// renders it. See docs/plans/surface-tiling-multiplexer/04-renderer-and-surfaces.md.
// ---------------------------------------------------------------------------

export type SurfaceRenderInput = {
  surface: SurfaceInstance;
  active: boolean;
};

export type SurfaceContribution = {
  kind: SurfaceKind;
  title(input: SurfaceInstance): string;
  defaultRegion: RegionId;
  closePolicy(input: SurfaceInstance): SurfaceClosePolicy;
  render(input: SurfaceRenderInput): ReactNode;
  canMirror?: boolean;
};
