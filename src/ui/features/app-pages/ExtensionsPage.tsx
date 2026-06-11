import "./app-pages.css";
import { CheckCircle2, Circle, KanbanSquare, Puzzle } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { listBundledExtensions, useOpenExtensionSurface } from "@/stores/extensions";
import { useAppPageNavigation } from "./appPageNavigation";

const actionBoardPlan = [
  {
    title: "Action item model and store",
    description:
      "Define persisted action items, columns, owners, execution mode, workspace scope, and audit events.",
    status: "next",
  },
  {
    title: "Action Board surface",
    description:
      "Build the real board from persisted state, with create, edit, move, filter, and review flows.",
    status: "planned",
  },
  {
    title: "Extension registration",
    description:
      "Register Action Board as a bundled extension only once the manifest, surface, and pin contribution are real.",
    status: "planned",
  },
  {
    title: "Agent handoff",
    description:
      "Connect background execution to Egregore through explicit action execution controls and logs.",
    status: "planned",
  },
];

export function ExtensionsPage() {
  const { closePage } = useAppPageNavigation();
  const openExtensionSurface = useOpenExtensionSurface();
  const extensions = listBundledExtensions();

  return (
    <div className="lens-extpage-root">
      <div className="lens-extpage-well">
        <section className="lens-extpage-hero">
          <div className="lens-extpage-hero-icon">
            <Puzzle style={{ width: 24, height: 24 }} />
          </div>
          <div className="u-min-w-0 u-flex-1">
            <div className="lens-extpage-hero-label">
              Extensions
            </div>
            <h1 className="lens-extpage-hero-h1">
              Bundled extensions
            </h1>
            <p className="lens-extpage-hero-desc">
              Action Board is the first bundled extension surface. It starts
              with a local persisted board and Linear-linked action items; sync
              and background execution can land behind the same shape later.
            </p>
          </div>
        </section>

        <section className="lens-extpage-layout">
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
                            ? "bundled extension"
                            : "planned extension"}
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
                              openExtensionSurface(extension.id, primarySurface.id);
                              closePage();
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
              <li>Pinning is backed by extension layout state.</li>
              <li>Linear links have source/key/URL fields.</li>
              <li>Agent execution has explicit status and logs.</li>
            </ul>
          </aside>
        </section>

        <section className="lens-extpage-plan-card">
          <div className="lens-extpage-plan-hd">
            <h2 className="lens-extpage-plan-title">
              Real Action Board implementation plan
            </h2>
          </div>
          <div className="lens-extpage-plan-rows">
            {actionBoardPlan.map((item) => (
              <div
                key={item.title}
                className="lens-extpage-plan-row"
              >
                <div className="lens-extpage-plan-icon-wrap">
                  {item.status === "next" ? (
                    <CheckCircle2 className="lens-extpage-plan-icon-next" style={{ width: 16, height: 16 }} />
                  ) : (
                    <Circle style={{ width: 16, height: 16 }} />
                  )}
                </div>
                <div className="u-min-w-0">
                  <div className="lens-extpage-plan-item-title">
                    {item.title}
                  </div>
                  <div className="lens-extpage-plan-item-desc">
                    {item.description}
                  </div>
                </div>
                <div className="lens-extpage-plan-status">{item.status}</div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
