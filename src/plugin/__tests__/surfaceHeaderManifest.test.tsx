// @vitest-environment jsdom
// C36 manifest surface plane: `"header": "descriptor"` + `ctx.surfaces.bind(id,
// Render, { header })`, gated both ways at activation, seated through a lazy
// factory that follows the CURRENT activation (deactivation and retry retire
// the provider handle exactly once).
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentType } from "react";
import {
  listRegisteredExtensions,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import type {
  ExtensionSurfaceRenderProps,
  RegisteredExtension,
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderHandle,
} from "@/ports";
import {
  resolvePaneContribution,
  type PaneContributionHeaderProps,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { loadManifests } from "../loadManifests";
import {
  __resetPluginActivations,
  registerManifestPlugins,
} from "../registerManifestPlugins";
import {
  acquireSurfaceHeaderOwner,
  surfaceHeaderInstance,
  useSurfaceHeaderDescriptor,
} from "@/stores/extensions/surfaceHeaderOwners";
import type { LensPlugin } from "../plugin";
import type { PluginContext } from "../context";

const PLUGIN_ID = "lens.testheader";

function manifest(home: Record<string, unknown>): Record<string, unknown> {
  return {
    id: PLUGIN_ID,
    name: "Test Header",
    version: "0.0.1",
    contributes: {
      surfaces: [
        { id: "home", label: "Home", slot: "main", chrome: "main", headerInset: "offset", ...home },
        { id: "pane", label: "Pane", slot: "right", chrome: "inspector" },
      ],
      projectIntegrations: [
        {
          id: "nexus",
          contract: "lens.project-nexus",
          version: 1,
          title: "Project threads",
          goToLabel: "Go to thread",
        },
      ],
    },
    capabilities: [],
  };
}

type Inner = { disposed: number; unsubscribed: number; listeners: Set<() => void> };

function innerProvider(describe: () => SurfaceHeaderDescriptor | null) {
  const inners: Inner[] = [];
  const factory = vi.fn<SurfaceHeaderFactory>(() => {
    const inner: Inner = { disposed: 0, unsubscribed: 0, listeners: new Set() };
    inners.push(inner);
    const snapshot = describe();
    return {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        inner.listeners.add(listener);
        return () => {
          inner.unsubscribed += 1;
          inner.listeners.delete(listener);
        };
      },
      dispose: () => {
        inner.disposed += 1;
      },
    };
  });
  return { factory, inners };
}

function plugin(bindHome: (ctx: PluginContext) => void): LensPlugin {
  return {
    activate(ctx) {
      bindHome(ctx);
      ctx.surfaces.bind("pane", () => <div />);
      ctx.projectIntegrations.bind("nexus", {
        Render: () => null,
        open: () => ({ extensionId: PLUGIN_ID, surfaceId: "home", params: {} }),
      });
    },
  };
}

function register(raw: Record<string, unknown>, lensPlugin: LensPlugin): RegisteredExtension {
  const result = registerManifestPlugins({
    manifests: loadManifests(() => [{ folder: PLUGIN_ID, raw }]),
    entries: { [PLUGIN_ID]: async () => ({ default: lensPlugin }) },
  });
  expect(result.failed).toEqual([]);
  return listRegisteredExtensions().find((extension) => extension.id === PLUGIN_ID)!;
}

const HOME_PANE: WorkbenchPane = {
  ["active"]: true,
  chrome: "main",
  id: "home-1",
  kind: "extension",
  slot: "main",
  title: "Home title",
  extensionId: PLUGIN_ID,
  extensionSurfaceId: "home",
  surfaceId: "home-1",
  params: { target: "bot" },
};

function Header() {
  const HeaderControls = resolvePaneContribution(HOME_PANE)?.HeaderControls as
    | ComponentType<PaneContributionHeaderProps>
    | undefined;
  if (!HeaderControls) throw new Error("no header seat");
  return <HeaderControls pane={HOME_PANE} paneId={HOME_PANE.id} slot="main" />;
}

function renderSurface(extension: RegisteredExtension, pane: WorkbenchPane = { params: {} } as unknown as WorkbenchPane) {
  const Render = extension.surfaces.find((surface) => surface.id === "home")!.Render;
  const props = {
    chat: null,
    contract: {} as ExtensionSurfaceRenderProps["contract"],
    extension: {} as ExtensionSurfaceRenderProps["extension"],
    pane,
    surface: {} as ExtensionSurfaceRenderProps["surface"],
    updateParams: () => {},
  } satisfies ExtensionSurfaceRenderProps;
  return render(<Render {...props} />);
}

// Title (and subtitle) text of the H0 chip; the plugin logo is not text here.
const chip = () =>
  [...document.querySelectorAll(".lens-header-chip .u-truncate")]
    .map((element) => element.textContent)
    .join("|");

beforeEach(() => {
  __resetPluginActivations();
  for (const extension of listRegisteredExtensions()) {
    if (extension.id === PLUGIN_ID) void unregisterExtension(extension.id);
  }
});
afterEach(cleanup);

describe("C36 manifest header descriptor seat", () => {
  it("registers a lazy factory only for a declaring surface; others are unchanged", () => {
    const extension = register(
      manifest({ header: "descriptor", headerRightControls: true }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, {
        header: () => ({ getSnapshot: () => null, subscribe: () => () => undefined }),
        HeaderRightControls: () => <div>right</div>,
      })),
    );
    const home = extension.surfaces.find((surface) => surface.id === "home")!;
    const pane = extension.surfaces.find((surface) => surface.id === "pane")!;
    expect(home.header).toBe("descriptor");
    expect(home.headerFactory).toBeTypeOf("function");
    expect(home.HeaderRightControls).toBeTypeOf("function");
    expect(home.HeaderControls).toBeUndefined();
    expect("header" in pane).toBe(false);
    expect("headerFactory" in pane).toBe(false);
  });

  it("renders the bound descriptor after lazy activation, beside HeaderRightControls", async () => {
    const provider = innerProvider(() => ({ title: "bot", subtitle: "claude" }));
    let seenInstanceId: string | undefined;
    const extension = register(
      manifest({ header: "descriptor", headerRightControls: true }),
      plugin((ctx) => ctx.surfaces.bind("home", ({ surfaceInstanceId }) => {
        seenInstanceId = surfaceInstanceId;
        return <div data-testid="bound-surface" />;
      }, {
        header: provider.factory,
        HeaderRightControls: () => <div>right-controls</div>,
      })),
    );
    render(<Header />);
    await waitFor(() => expect(chip()).toBe("bot|claude"));
    expect(provider.factory).toHaveBeenCalledWith({ surfaceInstanceId: "home-1", params: { target: "bot" } });
    renderSurface(extension, HOME_PANE);
    await waitFor(() => expect(screen.getByTestId("bound-surface")).toBeTruthy());
    expect(seenInstanceId).toBe(HOME_PANE.id);
    const Right = extension.surfaces.find((surface) => surface.id === "home")!.HeaderRightControls!;
    render(<Right pane={HOME_PANE} updateParams={() => {}} />);
    await waitFor(() => expect(screen.getByText("right-controls")).toBeTruthy());
  });

  it("fails activation when a declared surface binds no factory", async () => {
    const extension = register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />)),
    );
    renderSurface(extension, HOME_PANE);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('surface "home" declares "header": "descriptor"');
    expect(panel.textContent).toContain("did not bind a header factory");
  });

  it("fails activation when a factory is bound on a surface that does not declare it", async () => {
    const extension = register(
      manifest({}),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, {
        header: () => ({ getSnapshot: () => null, subscribe: () => () => undefined }),
      })),
    );
    renderSurface(extension, HOME_PANE);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('surfaces.bind("home") binds a header factory');
    expect(panel.textContent).toContain('does not declare "header": "descriptor"');
  });

  it("fails activation when the bound header is not a function", async () => {
    const extension = register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, {
        header: { getSnapshot: () => null } as unknown as SurfaceHeaderFactory,
      })),
    );
    renderSurface(extension, HOME_PANE);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain("header must be a factory function");
  });

  it("retires the provider handle exactly once on deactivation", async () => {
    const provider = innerProvider(() => ({ title: "bot" }));
    register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, { header: provider.factory })),
    );
    // Resolve the seat while registered; the chrome would unmount it after.
    const HeaderControls = resolvePaneContribution(HOME_PANE)!.HeaderControls!;
    const view = render(<HeaderControls pane={HOME_PANE} paneId="home-1" slot="main" />);
    await waitFor(() => expect(chip()).toBe("bot"));
    await act(async () => {
      await unregisterExtension(PLUGIN_ID);
    });
    expect(provider.inners).toHaveLength(1);
    expect([provider.inners[0]!.unsubscribed, provider.inners[0]!.disposed]).toEqual([1, 1]);
    expect(chip()).toBe("Home title");
    view.unmount();
    expect([provider.inners[0]!.unsubscribed, provider.inners[0]!.disposed]).toEqual([1, 1]);
  });

  it("binds a fresh provider handle on retry and fences the retired one", async () => {
    let generation = 0;
    const provider = innerProvider(() => ({ title: `activation ${generation}` }));
    const extension = register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => {
        generation += 1;
        ctx.surfaces.bind("home", () => <div />, { header: provider.factory });
      }),
    );
    const view = render(<Header />);
    await waitFor(() => expect(chip()).toBe("activation 1"));
    const retired = provider.inners[0]!;
    const lateListener = [...retired.listeners][0]!;
    act(() => {
      extension.projectIntegrations[0]!.activation!.retry();
    });
    await waitFor(() => expect(chip()).toBe("activation 2"));
    expect(provider.inners).toHaveLength(2);
    expect([retired.unsubscribed, retired.disposed]).toEqual([1, 1]);
    act(() => lateListener());
    expect(chip()).toBe("activation 2");
    view.unmount();
    expect([provider.inners[1]!.unsubscribed, provider.inners[1]!.disposed]).toEqual([1, 1]);
  });

  it("isolates a throwing bound factory to its own header", async () => {
    register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, {
        header: () => {
          throw new Error("provider boom");
        },
      })),
    );
    render(<Header />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(chip()).toBe("Home title");
  });
});

describe("C36 lazy manifest header isolation", () => {
  function registerCommandPlugin(id: string, declareHeader: boolean, activate: (ctx: PluginContext) => void) {
    const result = registerManifestPlugins({
      manifests: loadManifests(() => [{ folder: id, raw: {
        id, name: id, version: "0.0.1", capabilities: [],
        contributes: {
          surfaces: [{ id: "home", label: "Home", slot: "main", chrome: "main", headerInset: "offset", ...(declareHeader ? { header: "descriptor" } : {}) }],
          commands: [{ id: "start", title: "Start" }],
        },
      } }]),
      entries: { [id]: async () => ({ default: { activate(ctx: PluginContext) {
        activate(ctx);
        ctx.commands.bind("start", () => {});
      } } }) },
    });
    expect(result.failed).toEqual([]);
    return listRegisteredExtensions().find((extension) => extension.id === id)!;
  }

  afterEach(async () => {
    for (const id of ["lens.badheaderisolation", "lens.goodheaderisolation"]) {
      await unregisterExtension(id);
    }
  });

  it("a header getter that throws after bind never escapes into a sibling's activation", async () => {
    let throwGetter = false;
    let reads = 0;
    let goodActivations = 0;
    const header: SurfaceHeaderFactory = () => ({ getSnapshot: () => ({ title: "OK" }), subscribe: () => () => undefined });
    const options = {
      get header() {
        reads += 1;
        if (throwGetter) throw new Error("header getter boom");
        return header;
      },
    };
    const bad = registerCommandPlugin("lens.badheaderisolation", true, (ctx) =>
      ctx.surfaces.bind("home", () => null, options));
    await bad.commands[0]!.run({});
    // The bound fields were snapshotted once, at bind.
    expect(reads).toBe(1);
    throwGetter = true;
    const release = acquireSurfaceHeaderOwner(bad.surfaces[0]!.headerFactory!, surfaceHeaderInstance("pane-isolation", {}));
    release();
    expect(reads).toBe(1);
    const good = registerCommandPlugin("lens.goodheaderisolation", false, (ctx) => {
      goodActivations += 1;
      ctx.surfaces.bind("home", () => null);
    });
    await expect(good.commands[0]!.run({})).resolves.toBeUndefined();
    expect(goodActivations).toBe(1);
  });

  it("a getter that throws AT bind is a gate error for that plugin only", async () => {
    const bad = registerCommandPlugin("lens.badheaderisolation", true, (ctx) =>
      ctx.surfaces.bind("home", () => null, {
        get header(): SurfaceHeaderFactory {
          throw new Error("header getter boom");
        },
      }));
    const Render = bad.surfaces[0]!.Render;
    render(<Render {...({ chat: null, contract: {}, extension: {}, pane: { params: {} }, surface: {}, updateParams: () => {} } as unknown as ExtensionSurfaceRenderProps)} />);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain('surfaces.bind("home") options could not be read');
    let goodActivations = 0;
    const good = registerCommandPlugin("lens.goodheaderisolation", false, (ctx) => {
      goodActivations += 1;
      ctx.surfaces.bind("home", () => null);
    });
    await good.commands[0]!.run({});
    expect(goodActivations).toBe(1);
  });

  it("a throwing bound factory or subscribe leaves no activation listener behind", async () => {
    let mode: "factory" | "subscribe" = "factory";
    const bad = registerCommandPlugin("lens.badheaderisolation", true, (ctx) =>
      ctx.surfaces.bind("home", () => null, {
        header: () => {
          if (mode === "factory") throw new Error("factory boom");
          return {
            getSnapshot: () => ({ title: "x" }),
            subscribe: () => {
              throw new Error("subscribe boom");
            },
          };
        },
      }));
    await bad.commands[0]!.run({});
    for (const next of ["factory", "subscribe"] as const) {
      mode = next;
      const release = acquireSurfaceHeaderOwner(bad.surfaces[0]!.headerFactory!, surfaceHeaderInstance(`pane-${next}`, {}));
      release();
    }
    let goodActivations = 0;
    const good = registerCommandPlugin("lens.goodheaderisolation", false, (ctx) => {
      goodActivations += 1;
      ctx.surfaces.bind("home", () => null);
    });
    await expect(good.commands[0]!.run({})).resolves.toBeUndefined();
    expect(goodActivations).toBe(1);
  });

  it.each(["factory", "subscribe"] as const)(
    "retires late resources once after a synchronous activation retry from the provider's %s",
    async (phase) => {
      const id = `lens.badheaderretry${phase}`;
      let extension: RegisteredExtension | null = null;
      let retryOnce = true;
      const records: { subscribed: number; disposed: number; unsubscribed: number }[] = [];
      const retry = () => {
        if (!retryOnce) return;
        retryOnce = false;
        extension!.projectIntegrations[0]!.activation!.retry();
      };
      const result = registerManifestPlugins({
        manifests: loadManifests(() => [{ folder: id, raw: {
          id, name: id, version: "0.0.1", capabilities: [],
          contributes: {
            surfaces: [{ id: "home", label: "Home", slot: "main", chrome: "main", headerInset: "offset", header: "descriptor" }],
            commands: [{ id: "start", title: "Start" }],
            projectIntegrations: [{ id: "nexus", contract: "lens.project-nexus", version: 1, title: "Threads", goToLabel: "Go" }],
          },
        } }]),
        entries: { [id]: async () => ({ default: { activate(ctx: PluginContext) {
          ctx.surfaces.bind("home", () => null, { header: () => {
            const record = { subscribed: 0, disposed: 0, unsubscribed: 0 };
            records.push(record);
            if (phase === "factory") retry();
            return {
              getSnapshot: () => ({ title: "OK" }),
              subscribe: () => {
                record.subscribed += 1;
                if (phase === "subscribe") retry();
                return () => { record.unsubscribed += 1; };
              },
              dispose: () => { record.disposed += 1; },
            };
          } });
          ctx.commands.bind("start", () => {});
          ctx.projectIntegrations.bind("nexus", { Render: () => null, open: () => ({ extensionId: id, surfaceId: "home", params: {} }) });
        } } }) },
      });
      expect(result.failed).toEqual([]);
      extension = listRegisteredExtensions().find((item) => item.id === id)!;
      await extension.commands[0]!.run({});
      const release = acquireSurfaceHeaderOwner(extension.surfaces[0]!.headerFactory!, surfaceHeaderInstance(`pane-${phase}`, {}));
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The retired record's late resources were cleaned once, and only once.
      expect(records[0]).toEqual(
        phase === "factory"
          ? { subscribed: 0, disposed: 1, unsubscribed: 0 }
          : { subscribed: 1, disposed: 1, unsubscribed: 1 },
      );
      release();
      await unregisterExtension(id);
      expect(records.length).toBeGreaterThan(1);
      expect(records.slice(1)).toEqual(records.slice(1).map(() => ({ subscribed: 1, disposed: 1, unsubscribed: 1 })));
      expect(records[0]!.disposed).toBe(1);
    },
  );

  it.each(["getSnapshot call", "handle getter", "descriptor field getter"] as const)(
    "never adopts a value produced while its activation retried during a provider %s",
    async (stage) => {
      const id = `lens.badheaderstep${stage.replace(/ /g, "")}`.toLowerCase();
      let extension: RegisteredExtension | null = null;
      let retryOnce = true;
      let activations = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const dispose = vi.fn();
      const unsubscribe = vi.fn();
      const subscribe = vi.fn(() => unsubscribe);
      const retry = () => {
        if (!retryOnce) return;
        retryOnce = false;
        extension!.projectIntegrations[0]!.activation!.retry();
      };
      const descriptor = () => stage === "descriptor field getter"
        ? Object.defineProperty({}, "title", { enumerable: true, get() { retry(); return "retired activation title"; } })
        : { title: "retired activation title" };
      const result = registerManifestPlugins({
        manifests: loadManifests(() => [{ folder: id, raw: {
          id, name: id, version: "0.0.1", capabilities: [],
          contributes: {
            surfaces: [{ id: "home", label: "Home", slot: "main", chrome: "main", headerInset: "offset", header: "descriptor" }],
            commands: [{ id: "start", title: "Start" }],
            projectIntegrations: [{ id: "nexus", contract: "lens.project-nexus", version: 1, title: "Threads", goToLabel: "Go" }],
          },
        } }]),
        entries: { [id]: async () => ({ default: { async activate(ctx: PluginContext) {
          activations += 1;
          if (activations > 1) await held;
          ctx.surfaces.bind("home", () => null, { header: () => ({
            getSnapshot: () => {
              if (stage === "getSnapshot call") retry();
              return descriptor();
            },
            get subscribe() {
              if (stage === "handle getter") retry();
              return subscribe;
            },
            dispose,
          }) as unknown as SurfaceHeaderHandle });
          ctx.commands.bind("start", () => {});
          ctx.projectIntegrations.bind("nexus", { Render: () => null, open: () => ({ extensionId: id, surfaceId: "home", params: {} }) });
        } } }) },
      });
      expect(result.failed).toEqual([]);
      extension = listRegisteredExtensions().find((item) => item.id === id)!;
      await extension.commands[0]!.run({});
      const factory = extension.surfaces[0]!.headerFactory!;
      function Seat() {
        return <div>{useSurfaceHeaderDescriptor(factory, `lazy-${id}`, {})?.title ?? "fallback"}</div>;
      }
      const view = render(<Seat />);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledTimes(stage === "handle getter" ? 0 : 1);
      expect(unsubscribe).toHaveBeenCalledTimes(subscribe.mock.calls.length);
      expect(view.container.textContent).toBe("fallback");
      await act(async () => { await Promise.resolve(); });
      expect(view.container.textContent).toBe("fallback");
      await act(async () => { release(); await held; });
      view.unmount();
      await unregisterExtension(id);
    },
  );
});
