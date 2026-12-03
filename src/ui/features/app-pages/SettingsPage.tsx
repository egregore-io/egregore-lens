import "./app-pages.css";
import type { ReactNode } from "react";
import {
  ArrowLeft,
  Archive,
  Check,
  ChevronDown,
  FileSearch,
  FlaskConical,
  Palette,
  Puzzle,
  Tag,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import { getExtensionSurface } from "@/stores/extensions";
import { useSettings } from "@/stores/workbench/appChrome";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import type {
  SurfaceInstance,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import {
  getSettingsContributionByRoute,
  listSettingsContributions,
  type SettingsContribution,
} from "./settings/settingsContribution";
import { nativeSettingsRenderers } from "./settings/nativeSettingsContributions";

const SETTINGS_ICONS = {
  Puzzle,
  Archive,
  FileSearch,
  FlaskConical,
  Palette,
  "job-roles": Tag,
} as const;

export function SettingsPage() {
  const [section, setSection] = useSettingsSection();

  return (
    <div className="lens-settings-page lens-page-root">
      <SettingsNavigation section={section} setSection={setSection} />

      <main className="lens-settings-main u-min-w-0 u-flex-1 u-scroll-y">
        <SettingsContent section={section} setSection={setSection} />
      </main>
    </div>
  );
}

export function SettingsRailPane() {
  const [section, setSection] = useSettingsSection();

  return (
    <div
      className={cn(
        "lens-settings-page",
        "lens-page-root",
      )}
      style={{ height: "100%" }}
    >
      <SettingsNavigation section={section} setSection={setSection} />
    </div>
  );
}

export function SettingsContentPane() {
  const [section, setSection] = useSettingsSection();
  return (
    <div
      className={cn(
        "lens-settings-page",
        "lens-page-root",
      )}
      style={{ height: "100%" }}
    >
      <main className="lens-settings-main u-min-w-0 u-flex-1 u-scroll-y">
        <SettingsContent section={section} setSection={setSection} />
      </main>
    </div>
  );
}

function SettingsNavigation({
  section,
  setSection,
}: {
  section: string;
  setSection: (section: string) => void;
}) {
  const { closeSettings } = useSettings();
  const contributions = listSettingsContributions();

  return (
    <aside className="lens-settings-sidebar lens-settings-sidebar-inner">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={closeSettings}
        className="lens-settings-back"
        style={{ marginBottom: "var(--lens-space-5)" }}
      >
        <ArrowLeft style={{ width: 16, height: 16 }} />
        <span>Back to app</span>
      </Button>

      <nav className="lens-settings-nav">
        {contributions.map((contribution) => (
          <SettingsNavItem
            key={contribution.id}
            active={section === contribution.route.pageId}
            icon={settingsNavGraphic(contribution)}
            label={contribution.rail.label}
            testid={`settings-nav-${contribution.route.pageId}`}
            onClick={() => setSection(contribution.route.pageId)}
          />
        ))}
      </nav>
      <div className="lens-settings-sidebar-footer">
        <span>Egregore Lens · {LENS_VERSION}</span>
      </div>
    </aside>
  );
}

function SettingsContent({
  section,
  setSection,
}: {
  section: string;
  setSection: (section: string) => void;
}) {
  const { pluginAccessReview, clearPluginAccessReview } = useSettings();
  const contributions = listSettingsContributions();
  const contribution =
    getSettingsContributionByRoute({ pageId: section }) ??
    contributions[0] ??
    null;
  const componentId = contribution?.render.componentId;
  const Render =
    componentId && componentId in nativeSettingsRenderers
      ? nativeSettingsRenderers[
          componentId as keyof typeof nativeSettingsRenderers
        ]
      : null;
  const surfaceId = contribution?.render.surfaceId;

  return (
    <>
      <SettingsCompactNav
        contributions={contributions}
        activeContribution={contribution}
        section={section}
        setSection={setSection}
      />
      {contribution ? (
        <header className="lens-settings-shell-head">
          <h1 className="lens-settings-shell-title">{contribution.title}</h1>
          {contribution.description ? (
            <p className="lens-settings-shell-desc">
              {contribution.description}
            </p>
          ) : null}
        </header>
      ) : null}
      <div className="lens-settings-content">
        {Render ? <Render reviewPair={pluginAccessReview} onReviewBack={clearPluginAccessReview} /> : surfaceId ? <SettingsExtensionSurface surfaceId={surfaceId} /> : null}
      </div>
    </>
  );
}

function SettingsCompactNav({
  contributions,
  activeContribution,
  section,
  setSection,
}: {
  contributions: readonly SettingsContribution[];
  activeContribution: SettingsContribution | null;
  section: string;
  setSection: (section: string) => void;
}) {
  const { closeSettings } = useSettings();

  return (
    <div className="lens-settings-compact-bar">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="lens-settings-compact-switcher"
            data-testid="settings-section-switcher"
            aria-label={
              activeContribution
                ? `Settings section: ${activeContribution.rail.label}`
                : "Settings section"
            }
          >
            {activeContribution ? settingsNavGraphic(activeContribution) : null}
            <span className="lens-settings-compact-switcher-label">
              {activeContribution?.rail.label ?? "Settings"}
            </span>
            <ChevronDown
              className="lens-settings-compact-switcher-caret"
              aria-hidden="true"
            />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="lens-settings-compact-menu">
          {contributions.map((item) => {
            const isCurrent =
              section === item.route.pageId ||
              item.id === activeContribution?.id;
            return (
              <DropdownMenuItem
                key={item.id}
                data-active={isCurrent ? "true" : "false"}
                data-testid={`settings-switcher-item-${item.route.pageId}`}
                className="lens-settings-compact-menu-item"
                onSelect={() => setSection(item.route.pageId)}
              >
                {settingsNavGraphic(item)}
                <span>{item.rail.label}</span>
                {isCurrent ? (
                  <Check
                    className="lens-settings-compact-menu-check"
                    aria-hidden="true"
                  />
                ) : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={closeSettings}
        className="lens-settings-back lens-settings-compact-back"
        data-testid="settings-compact-back"
      >
        <ArrowLeft className="lens-settings-compact-back-icon" aria-hidden="true" />
        <span>Back to app</span>
      </Button>
    </div>
  );
}

// Injected by Vite from package.json; falls back for non-Vite test runs.
declare const __LENS_VERSION__: string | undefined;
const LENS_VERSION =
  typeof __LENS_VERSION__ === "string" ? __LENS_VERSION__ : "dev";

function useSettingsSection() {
  const settings = useSettings();
  return [settings.section, settings.setSection] as const;
}

function SettingsNavItem({
  active,
  icon,
  label,
  testid,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  testid?: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      data-active={active ? "true" : "false"}
      data-testid={testid}
      className="lens-settings-nav-item"
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}

function settingsNavGraphic(contribution: SettingsContribution): ReactNode {
  if (contribution.rail.glyph) {
    return (
      <span aria-hidden="true" className="lens-settings-nav-glyph">
        {contribution.rail.glyph}
      </span>
    );
  }
  return settingsIcon(contribution.rail.icon);
}

function settingsIcon(iconName: string | undefined): ReactNode {
  const Icon =
    iconName && iconName in SETTINGS_ICONS
      ? SETTINGS_ICONS[iconName as keyof typeof SETTINGS_ICONS]
      : Palette;
  return <Icon style={{ width: 16, height: 16 }} />;
}

function SettingsExtensionSurface({ surfaceId }: { surfaceId: string }) {
  const target = parseExtensionSurfaceRenderRef(surfaceId);
  if (!target) return null;

  const match = getExtensionSurface(target.extensionId, target.surfaceId);
  if (!match) return null;

  const pane = extensionSettingsPane(surfaceId, match.surface.label, target);
  const contract = extensionSettingsContract(pane, match.surface.label, target);
  const SurfaceRender = match.surface.Render;

  return (
    <SurfaceRender
      chat={contract.chat ?? null}
      contract={contract}
      extension={match.extension}
      pane={pane}
      surface={match.surface}
      updateParams={() => undefined}
    />
  );
}

function parseExtensionSurfaceRenderRef(
  surfaceId: string,
): { extensionId: string; surfaceId: string } | null {
  if (!surfaceId.startsWith("extension:")) return null;
  const rest = surfaceId.slice("extension:".length);
  const segments = rest.split(":");
  if (segments.length < 2) return null;
  const extensionSurfaceId = segments.pop();
  if (!extensionSurfaceId) return null;
  return {
    extensionId: segments.join(":"),
    surfaceId: extensionSurfaceId,
  };
}

function extensionSettingsPane(
  paneId: string,
  title: string,
  target: { extensionId: string; surfaceId: string },
): WorkbenchPane {
  return {
    active: true,
    chrome: "main",
    extensionId: target.extensionId,
    extensionSurfaceId: target.surfaceId,
    id: paneId,
    kind: "extension",
    params: {},
    slot: "main",
    surfaceId: paneId,
    title,
  };
}

function extensionSettingsContract(
  pane: WorkbenchPane,
  title: string,
  target: { extensionId: string; surfaceId: string },
): SurfaceContract {
  return buildSurfaceContractFromInstance({
    active: true,
    frame: "tile",
    regionId: "main",
    surface: extensionSettingsSurfaceInstance(pane, title, target),
  });
}

function extensionSettingsSurfaceInstance(
  pane: WorkbenchPane,
  title: string,
  target: { extensionId: string; surfaceId: string },
): SurfaceInstance {
  return {
    closePolicy: "locked",
    extensionId: target.extensionId,
    extensionSurfaceId: target.surfaceId,
    id: pane.id,
    kind: "extension",
    params: pane.params,
    regionAffinity: "main",
    title,
  };
}
