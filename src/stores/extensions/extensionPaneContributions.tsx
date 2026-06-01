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
        <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden">
          <div className="min-w-0 flex-1" />
          <div
            className="lens-header-chip flex min-w-0 shrink items-center gap-1.5 rounded-md px-2 text-muted-foreground"
            title={label}
          >
            <Icon className="size-3.5 shrink-0" />
            <span className="truncate">{label}</span>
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
