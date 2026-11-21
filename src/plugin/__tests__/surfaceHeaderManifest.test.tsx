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
  params: { target: "bob" },
};

function Header() {
  const HeaderControls = resolvePaneContribution(HOME_PANE)?.HeaderControls as
    | ComponentType<PaneContributionHeaderProps>
    | undefined;
  if (!HeaderControls) throw new Error("no header seat");
  return <HeaderControls pane={HOME_PANE} paneId={HOME_PANE.id} slot="main" />;
}

function renderSurface(extension: RegisteredExtension) {
  const Render = extension.surfaces.find((surface) => surface.id === "home")!.Render;
  const props = {
    chat: null,
    contract: {} as ExtensionSurfaceRenderProps["contract"],
    extension: {} as ExtensionSurfaceRenderProps["extension"],
    pane: { params: {} } as unknown as WorkbenchPane,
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
    const provider = innerProvider(() => ({ title: "bob", subtitle: "claude" }));
    const extension = register(
      manifest({ header: "descriptor", headerRightControls: true }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, {
        header: provider.factory,
        HeaderRightControls: () => <div>right-controls</div>,
      })),
    );
    render(<Header />);
    await waitFor(() => expect(chip()).toBe("bob|claude"));
    expect(provider.factory).toHaveBeenCalledWith({ surfaceInstanceId: "home-1", params: { target: "bob" } });
    const Right = extension.surfaces.find((surface) => surface.id === "home")!.HeaderRightControls!;
    render(<Right pane={HOME_PANE} updateParams={() => {}} />);
    await waitFor(() => expect(screen.getByText("right-controls")).toBeTruthy());
  });

  it("fails activation when a declared surface binds no factory", async () => {
    const extension = register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />)),
    );
    renderSurface(extension);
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
    renderSurface(extension);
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
    renderSurface(extension);
    const panel = await screen.findByTestId("plugin-gate-error");
    expect(panel.textContent).toContain("header must be a factory function");
  });

  it("retires the provider handle exactly once on deactivation", async () => {
    const provider = innerProvider(() => ({ title: "bob" }));
    register(
      manifest({ header: "descriptor" }),
      plugin((ctx) => ctx.surfaces.bind("home", () => <div />, { header: provider.factory })),
    );
    // Resolve the seat while registered; the chrome would unmount it after.
    const HeaderControls = resolvePaneContribution(HOME_PANE)!.HeaderControls!;
    const view = render(<HeaderControls pane={HOME_PANE} paneId="home-1" slot="main" />);
    await waitFor(() => expect(chip()).toBe("bob"));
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
