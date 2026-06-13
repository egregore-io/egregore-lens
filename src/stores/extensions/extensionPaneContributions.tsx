import { Blocks } from "lucide-react";
import {
  extensionPaneContributionId,
  registerPaneContributionResolver,
  type PaneContribution,
} from "@/ui/workbench/protocol";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { getExtensionSurface } from "./extensionStore";

let registered = false;

export function registerExtensionPaneContributions(): void {
  if (registered) return;
  registered = true;
  registerPaneContributionResolver(resolveExtensionPaneContribution);
}

// One stable PaneContribution per registered surface. Rebuilding the
// contribution (and its inline Render component) on every resolve hands React
// a new component identity each render, remounting the surface — and wiping
// its state — on every layout-state change.
type SurfaceMatch = NonNullable<ReturnType<typeof getExtensionSurface>>;
const contributionCache = new Map<
  string,
  { match: SurfaceMatch; contribution: PaneContribution }
>();

function resolveExtensionPaneContribution(
  pane: WorkbenchPane,
): PaneContribution | null {
  const extensionSurfaceId = pane.extensionSurfaceId ?? pane.surfaceId;
  if (pane.kind !== "extension" || !pane.extensionId || !extensionSurfaceId) {
    return null;
  }

  const match = getExtensionSurface(pane.extensionId, extensionSurfaceId);
  if (!match) return null;
  const cacheKey = `${match.extension.id}:${match.surface.id}`;
  const cached = contributionCache.get(cacheKey);
  if (
    cached &&
    cached.match.extension === match.extension &&
    cached.match.surface === match.surface
  ) {
    return cached.contribution;
  }
  const SurfaceRender = match.surface.Render;
  const SurfaceHeaderControls = match.surface.HeaderControls;
  const Icon = match.extension.Icon ?? Blocks;
  const label = match.surface.label ?? match.extension.name ?? "Extension";

  const contribution: PaneContribution = {
    Icon,
    id: extensionPaneContributionId(match.extension.id, match.surface.id),
    kind: "extension",
    title: label,
    HeaderControls({ pane: activePane, updatePaneParams }) {
      if (SurfaceHeaderControls) {
        return (
          <SurfaceHeaderControls
            pane={activePane}
            updateParams={(params) => updatePaneParams?.(activePane.id, params)}
          />
        );
      }
      return (
        <div className="u-row u-flex-1 u-min-w-0" style={{ height: "100%", overflow: "hidden" }}>
          <div className="u-min-w-0 u-flex-1" />
          <div
            className="lens-header-chip u-row u-min-w-0 u-shrink-0 u-gap-1"
            style={{ padding: "0 var(--lens-space-2)", borderRadius: "calc(var(--lens-radius-md) - 2px)" }}
            title={label}
          >
            <Icon className="lens-shell-glyph-sm u-shrink-0" />
            <span className="u-truncate">{label}</span>
          </div>
        </div>
      );
    },
    Render({ pane: activePane, updatePaneParams }) {
      return (
        <SurfaceRender
          extension={match.extension}
          pane={activePane}
          surface={match.surface}
          updateParams={(params) => updatePaneParams?.(activePane.id, params)}
        />
      );
    },
  };
  contributionCache.set(cacheKey, { match, contribution });
  return contribution;
}

registerExtensionPaneContributions();
