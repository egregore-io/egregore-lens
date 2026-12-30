import "./app-pages.css";
import { KanbanSquare, Puzzle } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { TabStrip } from "@/ui/design/patterns";
import { isCoreModuleId, listBundledExtensions } from "@/stores/extensions";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { useQuietLayout } from "@/lib/lensTheme";
import { PluginPages } from "./plugin-access/PluginPages";
import { PluginAccess } from "./plugin-access/PluginAccess";
import {
  clearPluginAccessReview,
  getPluginAccessState,
  setPluginsPageTab,
  usePluginAccessState,
  type PluginsPageTab,
} from "./plugin-access/pluginAccessStore";

const PLUGINS_PAGE_TABS = [
  { id: "bundled", label: "Bundled" },
  { id: "access", label: "Access" },
];

export function ExtensionsPage() {
  const navigation = useNavigation();
  const quiet = useQuietLayout();
  const extensions = listBundledExtensions().filter((extension) => !isCoreModuleId(extension.id));
  const { tab, review } = usePluginAccessState();

  // Back on a review a link opened returns to the view that asked for it.
  const onReviewBack = (fromRequest: boolean) => {
    const request = getPluginAccessState().review;
    clearPluginAccessReview();
    if (fromRequest && request?.returnOnBack && navigation.canGoBack) navigation.back();
  };

  if (quiet) return <PluginPages onReviewBack={onReviewBack} />;
  return (
    <div className="lens-extpage-root" data-plugin-access-scroll="">
      <div className="lens-extpage-well">
        <section className="lens-extpage-hero">
          <div className="lens-extpage-hero-icon">
            <Puzzle style={{ width: 24, height: 24 }} />
          </div>
          <div className="u-min-w-0 u-flex-1">
            <div className="lens-extpage-hero-label">
              Plugins
            </div>
            <h1 className="lens-extpage-hero-h1">
              {tab === "access" ? "Plugin access" : "Bundled plugins"}
            </h1>
            <p className="lens-extpage-hero-desc">
              {tab === "access"
                ? "Installed plugins, the interfaces they use from one another, and the access you allow."
                : "Bundled plugins expose real Lens workspace substrate: project dashboards, ticketing, runtime context, and eventually connected source sync behind the same surface contract."}
            </p>
          </div>
        </section>

        <TabStrip
          ariaLabel="Plugins"
          activeId={tab}
          items={PLUGINS_PAGE_TABS}
          onSelect={(id) => setPluginsPageTab(id as PluginsPageTab)}
        />

        {tab === "access" ? (
          <section className="lens-extpage-content" aria-label="Plugin access">
            <PluginAccess
              reviewPair={review?.pair ?? null}
              reviewBackLabel={review?.returnOnBack ? "Back to previous view" : undefined}
              onReviewBack={onReviewBack}
            />
          </section>
        ) : (
        <section className="lens-extpage-layout lens-extpage-content">
          <div className="u-stack u-gap-4">
            {extensions.map((extension) => {
              const Icon = extension.Icon || KanbanSquare;
              const primarySurface = extension.surfaces[0];
              return (
                <article
                  key={extension.id}
                  className="lens-extpage-article"
                >
                  <div className="u-row u-gap-3" style={{ alignItems: "flex-start" }}>
                    <div className="lens-extpage-article-icon">
                      <Icon className="lens-extpage-icon-glyph" />
                    </div>
                    <div className="u-min-w-0 u-flex-1">
                      <div className="u-row u-wrap u-gap-2">
                        <h2 className="lens-extpage-article-name">
                          {extension.name}
                        </h2>
                        <span className="lens-extpage-status-pill">
                          {extension.status === "installed"
                            ? "bundled plugin"
                            : "planned plugin"}
                        </span>
                      </div>
                      <p className="lens-extpage-article-desc">
                        {extension.description}
                      </p>
                      {extension.sources?.length ? (
                        <div className="lens-extpage-sources">
                          {extension.sources.map((source) => (
                            <span
                              key={source.id}
                              className="lens-extpage-source-chip"
                            >
                              {source.label} · {source.status === "manual-link" ? "manual link" : "planned sync"}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {primarySurface ? (
                        <div style={{ marginTop: "var(--lens-space-3)" }}>
                          <Button
                            size="sm"
                            onClick={() => {
                              navigation.to({
                                kind: "extension-surface",
                                extensionId: extension.id,
                                extensionSurfaceId: primarySurface.id,
                                params: {},
                              });
                            }}
                          >
                            Open {primarySurface.label}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          <aside className="lens-extpage-sidebar">
            <h2 className="lens-extpage-sidebar-title">Ship criteria</h2>
            <ul className="lens-extpage-sidebar-list">
              <li>Action items persist outside component state.</li>
              <li>Project surfaces consume backend project detail.</li>
              <li>Plugin panes open through the workbench surface path.</li>
              <li>Agent execution uses explicit runtime handoff points.</li>
            </ul>
          </aside>
        </section>
        )}
      </div>
    </div>
  );
}
