import { Blocks } from "lucide-react";
import {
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

function resolveExtensionPaneContribution(
  pane: WorkbenchPane,
): PaneContribution | null {
  if (pane.kind !== "extension" || !pane.extensionId || !pane.surfaceId) {
    return null;
  }

  const match = getExtensionSurface(pane.extensionId, pane.surfaceId);
  if (!match) return null;
  const SurfaceRender = match.surface.Render;
  const SurfaceHeaderControls = match.surface.HeaderControls;
  const Icon = match.extension.Icon ?? Blocks;
  const label = match.surface.label ?? match.extension.name ?? "Extension";

  return {
    Icon,
    id: `extension:${match.extension.id}:${match.surface.id}`,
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
}

registerExtensionPaneContributions();
