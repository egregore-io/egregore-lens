import { CheckCircle2, Circle, KanbanSquare, Puzzle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { listBundledExtensions } from "@/extensions/registry";
import { useAppPage } from "@/shell/AppPageContext";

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
  const { openPage } = useAppPage();
  const extensions = listBundledExtensions();

  return (
    <div className="h-full overflow-auto bg-background">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-8">
        <section className="flex min-w-0 items-start gap-4">
          <div className="flex size-12 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
            <Puzzle className="size-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Extensions
            </div>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">
              Bundled extensions
            </h1>
            <p className="mt-2 max-w-3xl text-sm leading-6 text-muted-foreground">
              Action Board is the first bundled extension surface. It starts
              with a local persisted board and Linear-linked action items; sync
              and background execution can land behind the same shape later.
            </p>
          </div>
        </section>

        <section className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
          <div className="space-y-4">
            {extensions.map((extension) => {
              const Icon = extension.Icon || KanbanSquare;
              const primarySurface = extension.surfaces[0];
              return (
                <article
                  key={extension.id}
                  className="rounded-lg border border-border bg-card p-4"
                >
                  <div className="flex items-start gap-3">
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary text-muted-foreground">
                      <Icon className="size-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-sm font-semibold text-foreground">
                          {extension.name}
                        </h2>
                        <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
                          {extension.status === "installed"
                            ? "bundled extension"
                            : "planned extension"}
                        </span>
                      </div>
                      <p className="mt-2 text-sm leading-6 text-muted-foreground">
                        {extension.description}
                      </p>
                      {extension.sources?.length ? (
                        <div className="mt-3 flex flex-wrap gap-1.5">
                          {extension.sources.map((source) => (
                            <span
                              key={source.id}
                              className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground"
                            >
                              {source.label} · {source.status === "manual-link" ? "manual link" : "planned sync"}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {primarySurface ? (
                        <Button
                          className="mt-3"
                          size="sm"
                          onClick={() =>
                            openPage("extension-surface", {
                              kind: "extension-surface",
                              extensionId: extension.id,
                              surfaceId: primarySurface.id,
                            })
                          }
                        >
                          Open {primarySurface.label}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          <aside className="rounded-lg border border-border bg-card p-4">
            <h2 className="text-sm font-semibold text-foreground">Ship criteria</h2>
            <ul className="mt-3 space-y-2 text-sm leading-6 text-muted-foreground">
              <li>Action items persist outside component state.</li>
              <li>Pinning is backed by extension layout state.</li>
              <li>Linear links have source/key/URL fields.</li>
              <li>Agent execution has explicit status and logs.</li>
            </ul>
          </aside>
        </section>

        <section className="rounded-lg border border-border bg-card">
          <div className="border-b border-border px-4 py-3">
            <h2 className="text-sm font-semibold text-foreground">
              Real Action Board implementation plan
            </h2>
          </div>
          <div className="divide-y divide-border">
            {actionBoardPlan.map((item) => (
              <div
                key={item.title}
                className="grid gap-3 px-4 py-3 md:grid-cols-[1.5rem_minmax(0,1fr)_6rem]"
              >
                <div className="pt-0.5 text-muted-foreground">
                  {item.status === "next" ? (
                    <CheckCircle2 className="size-4 text-sky-300" />
                  ) : (
                    <Circle className="size-4" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">
                    {item.title}
                  </div>
                  <div className="mt-1 text-sm leading-6 text-muted-foreground">
                    {item.description}
                  </div>
                </div>
                <div className="text-sm text-muted-foreground">{item.status}</div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
