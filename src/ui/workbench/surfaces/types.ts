import type { ReactNode } from "react";
import type {
  RegionId,
  SurfaceClosePolicy,
  SurfaceInstance,
  SurfaceKind,
} from "@/ui/workbench/protocol";
import type { SurfaceContract } from "@/ui/workbench/contracts";

// ---------------------------------------------------------------------------
// Surface registry contract. Features contribute surfaces; the generic renderer
// never imports them directly. The resolver looks up a contribution by kind and
// renders it. See docs/plans/surface-tiling-multiplexer/04-renderer-and-surfaces.md.
// ---------------------------------------------------------------------------

export type SurfaceRenderInput = {
  surface: SurfaceInstance;
  active: boolean;
  /** Optional during Phase 1; Phase 3 makes this required for all surfaces. */
  contract?: SurfaceContract;
};

export type SurfaceContribution = {
  kind: SurfaceKind;
  title(input: SurfaceInstance): string;
  defaultRegion: RegionId;
  closePolicy(input: SurfaceInstance): SurfaceClosePolicy;
  render(input: SurfaceRenderInput): ReactNode;
  canMirror?: boolean;
};
