import { Blocks } from "lucide-react";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import {
  extensionPaneContributionId,
  registerPaneContributionResolver,
  type PaneContribution,
} from "@/ui/workbench/protocol";
import type {
  SurfaceInstance,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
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
  const SurfaceHeaderRightControls = match.surface.HeaderRightControls;
  const Icon = match.extension.Icon ?? Blocks;
  const label = match.surface.label ?? match.extension.name ?? "Extension";

  const contribution: PaneContribution = {
    Icon,
    id: extensionPaneContributionId(match.extension.id, match.surface.id),
    kind: "extension",
    title: label,
    ...(match.surface.cardinality !== undefined
      ? { cardinality: match.surface.cardinality }
      : {}),
    ...(match.surface.instanceState !== undefined
      ? { instanceState: match.surface.instanceState }
      : {}),
    // The header-inset contract resolves from contributions (see
    // protocol/headerInset.ts) — the synthesized extension contribution must
    // carry the surface's declaration or extension surfaces fail open.
    ...(match.surface.headerInset !== undefined
      ? { headerInset: match.surface.headerInset }
      : {}),
    // Header right-zone seating resolves from contributions, just like
    // headerInset. The synthesized extension contribution must carry the
    // registered surface's declaration so AppHeader never reads open params to
    // decide which controls are allowed to render.
    ...(SurfaceHeaderRightControls
      ? {
          HeaderRightControls({
            contract,
            pane: activePane,
            paneId,
            slot,
            updatePaneParams,
          }) {
            return (
              <SurfaceHeaderRightControls
                active={activePane.active}
                contract={contract}
                pane={activePane}
                paneId={paneId}
                slot={slot}
                updateParams={(params, options) =>
                  updatePaneParams?.(activePane.id, params, options)
                }
              />
            );
          },
        }
      : {}),
    HeaderControls({
      contract,
      pane: activePane,
      paneId,
      slot,
      updatePaneParams,
    }) {
      if (SurfaceHeaderControls) {
        return (
          <SurfaceHeaderControls
            active={activePane.active}
            contract={contract}
            pane={activePane}
            paneId={paneId}
            slot={slot}
            updateParams={(params, options) =>
              updatePaneParams?.(activePane.id, params, options)
            }
          />
        );
      }
      const displayTitle = activePane.title?.trim() || label;
      return (
        <div className="u-row u-flex-1 u-min-w-0" style={{ height: "100%", overflow: "hidden" }}>
          <div className="u-min-w-0 u-flex-1" />
          <div
            className="lens-header-chip u-row u-min-w-0 u-shrink-0 u-gap-1"
            style={{ padding: "0 var(--lens-space-2)", borderRadius: "calc(var(--lens-radius-md) - 2px)" }}
            title={displayTitle}
          >
            <Icon className="lens-shell-glyph-sm u-shrink-0" />
            <span className="u-truncate">{displayTitle}</span>
          </div>
        </div>
      );
    },
    Render({ contract, pane: activePane, updatePaneParams }) {
      const surfaceContract = extensionSurfaceContractForPane(
        activePane,
        match,
        contract,
      );
      return (
        <SurfaceRender
          chat={surfaceContract.chat ?? null}
          contract={surfaceContract}
          extension={match.extension}
          pane={activePane}
          surface={match.surface}
          updateParams={(params, options) =>
            updatePaneParams?.(activePane.id, params, options)
          }
        />
      );
    },
  };
  contributionCache.set(cacheKey, { match, contribution });
  return contribution;
}

registerExtensionPaneContributions();

export function extensionSurfaceContractForPane(
  pane: WorkbenchPane,
  match: SurfaceMatch,
  contract?: SurfaceContract,
): SurfaceContract {
  if (contract) return contract;
  return buildSurfaceContractFromInstance({
    active: pane.active,
    frame: pane.chrome === "floating" ? "floating" : "tile",
    regionId: pane.slot,
    surface: extensionSurfaceInstanceForPane(pane, match),
  });
}

function extensionSurfaceInstanceForPane(
  pane: WorkbenchPane,
  match: SurfaceMatch,
): SurfaceInstance {
  return {
    id: pane.surfaceId ?? pane.id,
    kind: "extension",
    title: pane.title || match.surface.label,
    closePolicy: pane.closable === false ? "locked" : "close-leaf",
    regionAffinity: pane.slot,
    extensionId: match.extension.id,
    extensionSurfaceId: match.surface.id,
    ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
    ...(pane.params !== undefined ? { params: pane.params } : {}),
  };
}
