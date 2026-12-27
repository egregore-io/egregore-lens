// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { BrowserSurface } from "./BrowserSurfaceView";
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

function siteRow(name: string): HTMLElement {
  if (!document.querySelector('.list-pane[data-list="drawer"]')) fireEvent.click(screen.getByRole("button", { name: "Sites" }));
  return within(screen.getByRole("region", { name: "Open sites" })).getByRole("button", { name });
}

const sleeps = (name: string) => siteRow(name).closest(".list-row")?.hasAttribute("data-asleep");

describe("BrowserSurface explicit tab suspension", () => {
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
    siteRow(tabs[2]!.title);
    fireEvent.click(screen.getByRole("button", { name: "Put the other sites to sleep" }));
    await waitFor(() =>
      expect(view.container.querySelectorAll("webview")).toHaveLength(1),
    );
    expect(window.lensElectron!.browserDisposeGuest).toHaveBeenCalledTimes(4);

    const suspendedTab = siteRow(tabs[2]!.title);
    expect(sleeps(tabs[2]!.title)).toBe(true);
    expect(suspendedTab.title).toContain("Asleep. It loads again when you open it");

    // Clicking a suspended tab clears suspension and remounts its guest.
    fireEvent.click(suspendedTab);
    view.rerender(<BrowserSurface contract={contract} />);
    await waitFor(() => {
      const srcs = Array.from(view.container.querySelectorAll("webview")).map(
        (node) => node.getAttribute("src"),
      );
      expect(srcs).toContain("https://three.example.test/");
    });
    expect(sleeps(tabs[2]!.title)).toBe(false);
  });

  it("retires the suspension flag when closing an active neighbor automatically activates a suspended tab", async () => {
    const urls = [
      "https://alpha.example.test/",
      "https://beta.example.test/",
      "https://gamma.example.test/",
    ];
    const tabs = urls.map((url) => browserTabFromSource(url));
    const contract = createBrowserContract("browser-auto-resume", {
      tabs,
      activeTabId: tabs[2]!.id,
    });

    const view = render(<BrowserSurface contract={contract} />);
    await waitFor(() =>
      expect(view.container.querySelectorAll("webview")).toHaveLength(3),
    );

    // Explicitly suspend inactive tabs (alpha and beta).
    siteRow(tabs[2]!.title);
    fireEvent.click(screen.getByRole("button", { name: "Put the other sites to sleep" }));
    await waitFor(() =>
      expect(view.container.querySelectorAll("webview")).toHaveLength(1),
    );
    (window.lensElectron!.browserDisposeGuest as ReturnType<typeof vi.fn>).mockClear();

    // Close active tab (gamma): beta is automatically activated and must resume permanently.
    const gammaTab = siteRow(tabs[2]!.title);
    gammaTab.focus();
    fireEvent.keyDown(gammaTab, { key: "w", ctrlKey: true });
    view.rerender(<BrowserSurface contract={contract} />);

    await waitFor(() => {
      const srcs = Array.from(view.container.querySelectorAll("webview")).map(
        (node) => node.getAttribute("src"),
      );
      expect(srcs).toEqual(["https://beta.example.test/"]);
    });

    // Switch away from beta to alpha: beta must stay live (never silently re-suspend!).
    fireEvent.click(siteRow(tabs[0]!.title));
    view.rerender(<BrowserSurface contract={contract} />);

    await waitFor(() => {
      const srcs = Array.from(view.container.querySelectorAll("webview")).map(
        (node) => node.getAttribute("src"),
      );
      expect(srcs).toContain("https://alpha.example.test/");
      expect(srcs).toContain("https://beta.example.test/");
    });
    expect(sleeps(tabs[1]!.title)).toBe(false);
  });
});
