import { Blocks, Repeat2, Users } from "lucide-react";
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
import { Identicon } from "@/plugin/presentation/identicon";
import {
  registeredExtensionIsDisabled,
  subscribeRegisteredExtensions,
} from "./extensionHost";
import { getExtensionSurface } from "./extensionStore";
import { useSurfaceHeaderDescriptor, type SurfaceHeaderRegistration } from "./surfaceHeaderOwners";
import {
  chooseExtensionTitleSeat,
  ExtensionDescriptorTitle,
  ExtensionFallbackTitle,
  type SurfaceHeaderAvatar,
} from "./ExtensionTitleSeat";

// The ONE drawing door for descriptor avatars: the kernel's shared identicon
// primitive (also exposed to plugins through `@lens/plugin`), sized like the
// extension logo. Isolated here so the renderer never names a provider.
const HeaderAvatar: SurfaceHeaderAvatar = ({ seed }) => (
  <Identicon seed={seed} className="lens-shell-glyph-sm u-shrink-0" />
);

let registered = false;

export function registerExtensionPaneContributions(): void {
  if (registered) return;
  registered = true;
  registerPaneContributionResolver(
    resolveExtensionPaneContribution,
    subscribeRegisteredExtensions,
  );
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
  if (registeredExtensionIsDisabled(pane.extensionId)) {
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
  const SurfaceHeaderFactory = match.surface.headerFactory;
  // C36: header owners live exactly as long as THIS registration: the exact
  // registered extension record (a new one per registerBundledExtension, even
  // when the same contribution object is registered again) AND its surface.
  // Removal or replacement retires them through the registry.
  const headerRegistration: SurfaceHeaderRegistration = Object.freeze({
    isCurrent: () => {
      if (registeredExtensionIsDisabled(match.extension.id)) return false;
      const current = getExtensionSurface(match.extension.id, match.surface.id);
      return current?.extension === match.extension && current.surface === match.surface;
    },
    subscribe: subscribeRegisteredExtensions,
  });
  const Icon =
    match.extension.id === "lens.nexus" && match.surface.id === "nexus-agents"
      ? Users
      : match.extension.id === "lens.nexus" && match.surface.id === "nexus-jobs"
        ? Repeat2
        : (match.extension.Icon ?? Blocks);
  const label = match.surface.label ?? match.extension.name ?? "Extension";

  const contribution: PaneContribution = {
    Icon,
    TabSign: match.surface.TabSign,
    TabMark: SurfaceHeaderFactory ? function DescriptorTabMark({ pane, fallback }) {
      const descriptor = useSurfaceHeaderDescriptor(
        SurfaceHeaderFactory, pane.surfaceId ?? pane.id, pane.params, headerRegistration,
      );
      return descriptor?.leading?.kind === "avatar"
        ? <Identicon seed={descriptor.leading.seed} className="lens-pane-tab-avatar u-shrink-0" />
        : <>{fallback}</>;
    } : undefined,
    TabStatus: SurfaceHeaderFactory ? function DescriptorTabStatus({ pane }) {
      const descriptor = useSurfaceHeaderDescriptor(
        SurfaceHeaderFactory, pane.surfaceId ?? pane.id, pane.params, headerRegistration,
      );
      const st = descriptor?.tabStatus;
      if (!st) return null;
      return (
        <span
          className="lens-surface-frame-item"
          role="img"
          aria-label={st.label}
          title={st.label}
          data-frame-item="state"
          data-kind="item"
          data-tone={st.tone}
        >
          <span className="lens-surface-frame-item-icon">
            <span className="lens-tab-status-dot" aria-hidden="true" />
          </span>
        </span>
      );
    } : undefined,
    TabTitle: SurfaceHeaderFactory ? function DescriptorTabTitle({
      pane,
      fallbackTitle,
      fallbackTooltip,
      children,
    }) {
      const descriptor = useSurfaceHeaderDescriptor(
        SurfaceHeaderFactory, pane.surfaceId ?? pane.id, pane.params, headerRegistration,
      );
      const title = descriptor?.title?.trim() ?? "";
      const subtitle = (descriptor?.subtitle ?? descriptor?.subtitleMark?.label)?.trim() ?? "";
      if (!title) {
        return <>{children({ title: fallbackTitle, tooltip: fallbackTooltip })}</>;
      }
      return (
        <>
          {children({
            title,
            tooltip: subtitle ? `${title} · ${subtitle}` : title,
          })}
        </>
      );
    } : undefined,
    id: extensionPaneContributionId(match.extension.id, match.surface.id),
    kind: "extension",
    title: label,
    defaultSlot: match.surface.preferredSlot,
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
    headerOnlyNames: match.surface.headerInPage || chooseExtensionTitleSeat({ HeaderControls: SurfaceHeaderControls, headerFactory: SurfaceHeaderFactory }) === "fallback",
    HeaderControls({
      contract,
      pane: activePane,
      paneId,
      slot,
      updatePaneParams,
    }) {
      // C36 title seat precedence (ExtensionTitleSeat.tsx): explicit custom
      // HeaderControls, else a declared descriptor, else the generated chip.
      // The seat fields were read once, at contribution build (above).
      const seat = chooseExtensionTitleSeat({
        HeaderControls: SurfaceHeaderControls,
        headerFactory: SurfaceHeaderFactory,
      });
      if (seat === "explicit" && SurfaceHeaderControls) {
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
      if (seat === "descriptor" && SurfaceHeaderFactory) {
        return (
          <ExtensionDescriptorTitle
            factory={SurfaceHeaderFactory}
            fallbackTitle={displayTitle}
            Icon={Icon}
            Avatar={HeaderAvatar}
            pane={activePane}
            registration={headerRegistration}
          />
        );
      }
      return <ExtensionFallbackTitle title={displayTitle} Icon={Icon} />;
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
