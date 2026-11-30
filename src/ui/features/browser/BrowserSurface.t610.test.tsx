// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createSurfaceStateStore } from "@/stores/workbench/engine/surfaceStateSlice";
import { browserTabFromSource } from "@/ui/features/explorer/browserTabs";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
  type SurfaceInstanceStateContract,
} from "@/ui/workbench/contracts";
import {
  createDefaultLayout,
  createIdFactory,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { BrowserSurface } from "./BrowserSurface";
import { browserSurfaceState } from "./browserSurfaceState";

function createBrowserContract(
  surfaceId: string,
  params: Record<string, unknown>,
): SurfaceContract {
  const store = createSurfaceStateStore();
  const surface: SurfaceInstance = {
    closePolicy: "close-region-if-last",
    id: surfaceId,
    kind: "browser",
    params,
    regionAffinity: "right",
    title: "Browser",
  };
  const layout = createDefaultLayout(createIdFactory());
  layout.surfaces = { [surfaceId]: surface };
  store.getState().reconcile(layout, () => browserSurfaceState);
  const instanceState: SurfaceInstanceStateContract = {
    get snapshot() {
      return store.getState().records[surfaceId]!.snapshot;
    },
    patch: (patch) => store.getState().patch(surfaceId, patch),
    reset: () => store.getState().reset(surfaceId),
  };
  return buildSurfaceContractFromInstance({
    active: true,
    instanceState,
    layoutActions: {},
    surface,
  });
}

describe("BrowserSurface T-610 explicit tab suspension", () => {
  beforeEach(() => {
    window.lensElectron = {
      browserResolveGuest: vi.fn(async ({ binding }) => ({
        identity: `url:${binding.guest.source.url}`,
        partition: "persist:lens-browser:host-issued",
      })),
      browserDisposeGuest: vi.fn().mockResolvedValue(undefined),
    } as never;
  });

  afterEach(() => {
    cleanup();
    delete window.lensElectron;
    vi.restoreAllMocks();
  });

  it("keeps all open stateful tabs live across 4+ tabs and suspends inactive guests only on explicit action with reload signaling", async () => {
    const urls = [
      "https://one.example.test/",
      "https://two.example.test/",
      "https://three.example.test/",
      "https://four.example.test/",
      "https://five.example.test/",
    ];
    const tabs = urls.map((url) => browserTabFromSource(url));
    const contract = createBrowserContract("browser-suspend", {
      tabs,
      activeTabId: tabs[4]!.id,
    });

    const view = render(<BrowserSurface contract={contract} />);

    // Visiting 4+ tabs must NOT silently destroy other open tabs' guests.
    await waitFor(() =>
      expect(view.container.querySelectorAll("webview")).toHaveLength(5),
    );
    expect(window.lensElectron!.browserDisposeGuest).not.toHaveBeenCalled();

    // Explicit user suspension releases inactive guests and marks suspended tabs clearly.
    fireEvent.click(screen.getByRole("button", { name: "Suspend inactive tabs" }));
    await waitFor(() =>
      expect(view.container.querySelectorAll("webview")).toHaveLength(1),
    );
    expect(window.lensElectron!.browserDisposeGuest).toHaveBeenCalledTimes(4);

    const suspendedTab = screen.getByRole("tab", { name: tabs[2]!.title });
    expect(suspendedTab.className).toContain("browser-web-tab-suspended");
    expect(suspendedTab.getAttribute("title")).toContain("suspended — click to reload");

    // Clicking a suspended tab clears suspension and remounts its guest.
    fireEvent.click(suspendedTab);
    view.rerender(<BrowserSurface contract={contract} />);
    await waitFor(() => {
      const srcs = Array.from(view.container.querySelectorAll("webview")).map(
        (node) => node.getAttribute("src"),
      );
      expect(srcs).toContain("https://three.example.test/");
    });
    expect(screen.getByRole("tab", { name: tabs[2]!.title }).className).not.toContain(
      "browser-web-tab-suspended",
    );
  });
});
