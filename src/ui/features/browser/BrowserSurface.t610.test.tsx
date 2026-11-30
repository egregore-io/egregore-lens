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
import {
  BrowserSurface,
  MAX_LIVE_BROWSER_TABS,
  selectLiveBrowserTabIds,
} from "./BrowserSurface";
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

describe("BrowserSurface T-610 live webview cap", () => {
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

  it("selectLiveBrowserTabIds keeps active + most recent tabs up to MAX_LIVE_BROWSER_TABS", () => {
    const tabs = [1, 2, 3, 4, 5].map((n) =>
      browserTabFromSource(`https://example.com/${n}`),
    );
    const live = selectLiveBrowserTabIds(
      tabs,
      tabs[4]!.id,
      [tabs[0]!.id, tabs[2]!.id, tabs[3]!.id, tabs[4]!.id],
    );
    expect(live.size).toBe(MAX_LIVE_BROWSER_TABS);
    expect(live.has(tabs[4]!.id)).toBe(true);
    expect(live.has(tabs[3]!.id)).toBe(true);
    expect(live.has(tabs[2]!.id)).toBe(true);
    expect(live.has(tabs[0]!.id)).toBe(false);
    expect(live.has(tabs[1]!.id)).toBe(false);
  });

  it("mounts at most MAX_LIVE_BROWSER_TABS webviews and disposes evicted guests", async () => {
    const urls = [
      "https://one.example.test/",
      "https://two.example.test/",
      "https://three.example.test/",
      "https://four.example.test/",
      "https://five.example.test/",
    ];
    const tabs = urls.map((url) => browserTabFromSource(url));
    const contract = createBrowserContract("browser-cap", {
      tabs,
      activeTabId: tabs[4]!.id,
    });

    const view = render(<BrowserSurface contract={contract} />);

    await waitFor(() =>
      expect(view.container.querySelectorAll("webview")).toHaveLength(
        MAX_LIVE_BROWSER_TABS,
      ),
    );
    const initialSrcs = Array.from(view.container.querySelectorAll("webview")).map(
      (node) => node.getAttribute("src"),
    );
    expect(initialSrcs).toContain("https://five.example.test/");

    // Switching to an evicted tab mounts it and disposes the displaced background guest.
    fireEvent.click(screen.getByRole("tab", { name: tabs[2]!.title }));
    view.rerender(<BrowserSurface contract={contract} />);
    await waitFor(() => {
      const srcs = Array.from(view.container.querySelectorAll("webview")).map(
        (node) => node.getAttribute("src"),
      );
      expect(srcs).toHaveLength(MAX_LIVE_BROWSER_TABS);
      expect(srcs).toContain("https://three.example.test/");
    });
    expect(window.lensElectron!.browserDisposeGuest).toHaveBeenCalled();
  });
});
