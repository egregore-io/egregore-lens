/**
 * The shell's row extras for work-area panes (story 1). What used to
 * reach only the lone main pane's row seated in the app header now reaches
 * every pane's own row:
 * - a surface's contribution header controls (identity fallback) and right
 *   controls (tools), when the surface declares no frame header;
 * - an app page's page controls (profile and marketplace navigation);
 * - the chat's Brief button, on the tab the Brief follows today (main's
 *   active chat). The Brief itself is unchanged (story 5).
 */
import { useQuietLayout } from "@/lib/lensTheme";
import { useCallback, useMemo, type ReactNode } from "react";
import { Info } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import { useProfilePort } from "@/stores/ai/profiles";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { appPageViewRef } from "@/stores/workbench/navigation/appPageViewRef";
import {
  resolvePaneContribution,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { requestSurfaceParamsUpdate } from "@/ui/workbench/routing";
import { TileRowExtrasContext, type TileRowExtras } from "@/ui/workbench/frame/tileRowExtras";
import { appPageFromContributionId, type AppPage } from "./header/appPage";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { MarketplaceHeaderControls } from "./header/MarketplaceHeaderControls";

import { useBriefButtonSeat } from "../frame/briefSeat";
export { useBriefButtonSeat, setBriefButtonSeat, type BriefButtonSeat } from "../frame/briefSeat";

function PaneBriefButton({ surfaceId }: { surfaceId: string }) {
  const seat = useBriefButtonSeat();
  if (!seat || seat.surfaceId !== surfaceId) return null;
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="icon-xs"
      className="lens-header-button lens-header-brief-button"
      aria-label="Session brief"
      aria-pressed={seat.active}
      title="Session brief"
      data-active={seat.active ? "true" : undefined}
      onClick={seat.onPress}
    >
      <Info className="lens-shell-glyph-sm" />
    </IconButton>
  );
}

// --- Contribution header controls ---------------------------------------------

function contributionOf(surface: SurfaceInstance) {
  try {
    return resolvePaneContribution(surfaceToPane(surface, true));
  } catch {
    return null;
  }
}

function PaneHeaderControls({ surface }: { surface: SurfaceInstance }) {
  const pane = surfaceToPane(surface, true);
  const Controls = contributionOf(surface)?.HeaderControls;
  if (!Controls) return null;
  return (
    <Controls
      active
      pane={pane}
      paneId={pane.id}
      slot={pane.slot}
      updatePaneParams={requestSurfaceParamsUpdate}
    />
  );
}

function PaneHeaderRightControls({ surface }: { surface: SurfaceInstance }) {
  const pane = surfaceToPane(surface, true);
  const Controls = contributionOf(surface)?.HeaderRightControls;
  if (!Controls) return null;
  return (
    <Controls
      active
      pane={pane}
      paneId={pane.id}
      slot="main"
      updatePaneParams={requestSurfaceParamsUpdate}
    />
  );
}

function AppPageControls({ page }: { page: AppPage }) {
  if (!egregoreChatEnabled) return null;
  return <LegacyAppPageControls page={page} />;
}

function LegacyAppPageControls({ page }: { page: AppPage }) {
  const profilePort = useProfilePort();
  const { activeProfile, profiles } = profilePort;
  const navigation = useNavigation();
  const onNavigate = useCallback(
    (next: AppPage) => navigation.to(appPageViewRef(next)),
    [navigation],
  );
  const onManage = useCallback(() => {
    window.dispatchEvent(new CustomEvent("lens:marketplace-reset-view"));
    window.requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent("lens:marketplace-reset-view")),
    );
  }, []);
  return (
    <MarketplaceHeaderControls
      activePage={page}
      activeProfileId={activeProfile?.profile_id ?? ""}
      activeProfileName={activeProfile?.bundle.name ?? "Profile"}
      profiles={profiles}
      onManage={onManage}
      onNavigate={onNavigate}
      onProfileSelect={(profileId) => {
        if (profileId) void profilePort.switchProfile(profileId).catch(() => {});
      }}
    />
  );
}

export function WorkbenchTileRowExtras({ children }: { children: ReactNode }) {
  const quiet = useQuietLayout();
  const extras = useMemo<TileRowExtras>(
    () => ({
      identityFallback: (surface) => {
        const contribution = contributionOf(surface);
        const page = appPageFromContributionId(contribution?.id);
        // There the Plugins page has a frame of its own, and nothing on it belongs to a profile.
        if (page === "extensions" && quiet) return undefined;
        if (page) return <AppPageControls page={page} />;
        // The row says the name itself, where it needs to.
        if (quiet && contribution?.headerOnlyNames) return undefined;
        return contribution?.HeaderControls ? <PaneHeaderControls surface={surface} /> : undefined;
      },
      extraTools: (surface) =>
        contributionOf(surface)?.HeaderRightControls ? (
          <PaneHeaderRightControls surface={surface} />
        ) : undefined,
      beforeCapsule: (surface) => <PaneBriefButton surfaceId={surface.id} />,
    }),
    [quiet],
  );
  return (
    <TileRowExtrasContext.Provider value={extras}>{children}</TileRowExtrasContext.Provider>
  );
}
