// @vitest-environment jsdom
// C36 through the real header and the work-area pane: a main extension
// surface's descriptor fills its pane's row identity; the right-region tab of
// the same surface kind keeps its instance title; nothing reaches the layout.
// T-910: the lone main pane's row used to be seated in the app header's title
// pill; every pane now draws its own row (main-v3), and the row extras
// (WorkbenchTileRowExtras) carry the contribution's header controls to it.
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { RegisteredExtension, SurfaceHeaderFactory } from "@/ports";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import {
  LayoutStoreProvider,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { serializeLayout } from "@/stores/workbench/layout/persistence";
import {
  NavigationProvider,
  useNavigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { AppHeader } from "./AppHeader";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { TiledLayout } from "@/ui/workbench/layout";
import { WorkbenchTileRowExtras } from "./WorkbenchTileRowExtras";

type Probe = {
  layout: ReturnType<typeof useLayoutPort>;
  navigation: ReturnType<typeof useNavigation>;
};

const runtime = createTestRuntime();
const registered: RegisteredExtension[] = [];
afterEach(async () => {
  cleanup();
  while (registered.length > 0) await registered.pop()?.dispose();
});

function Shell({ children, onProbe }: { children: ReactNode; onProbe: (probe: Probe) => void }) {
  function ProbeReader() {
    onProbe({ layout: useLayoutPort(), navigation: useNavigation() });
    return null;
  }
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral>
              <SettingsProvider>
                <NavigationProvider>
                  <ProbeReader />
                  {children}
                  <WorkArea />
                </NavigationProvider>
              </SettingsProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

/** The work area under the header: the real tiled layout with the row extras. */
function WorkArea() {
  const layout = useLayoutPort();
  return (
    <WorkbenchTileRowExtras>
      <TiledLayout port={layout} renderSurface={(surface) => surface.kind === "mockups" ? <ReviewToolbar /> : <div>{surface.title} body</div>} />
    </WorkbenchTileRowExtras>
  );
}

const Icon: ComponentType<{ className?: string }> = ({ className }) => (
  <svg data-icon="ext-logo" className={className} />
);

describe("C36 descriptor through AppHeader", () => {
  it("keeps main and right avatars independent without changing stored titles", async () => {
    const factory: SurfaceHeaderFactory = (instance) => {
      const descriptor = Object.freeze({
        title: `live:${instance.params.target}`,
        leading: Object.freeze({ kind: "avatar" as const, seed: `seed:${instance.params.target}` }),
        status: Object.freeze({ tone: "positive" as const, label: "online" }),
      });
      return { getSnapshot: () => descriptor, subscribe: () => () => undefined };
    };
    const extension = registerBundledExtension(
      { id: "lens.c36.header", name: "C36 Header", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({
          id: "conversation",
          label: "Conversation label",
          description: "d",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          header: "descriptor",
          headerFactory: factory,
          Render: () => <div>conversation body</div>,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);
    let probe: Probe | null = null;
    const current = () => {
      if (!probe) throw new Error("probe not mounted");
      return probe;
    };
    const view = render(
      <Shell onProbe={(next) => { probe = next; }}>
        <AppHeader />
      </Shell>,
    );
    act(() => {
      current().navigation.to({
        kind: "extension-surface",
        extensionId: extension.id,
        extensionSurfaceId: "conversation",
        params: { target: "bravo" },
        title: "Stored main title",
      });
    });
    act(() => {
      const [input] = buildExtensionSurfaceOpenInputs({
        extensionId: extension.id,
        surfaceId: "conversation",
        params: { target: "carol" },
        title: "Stored right title",
        regionAffinity: "right",
      });
      current().layout.openSurface(input!);
    });

    const pill = () =>
      view.container.querySelector(
        "[data-pane-leaf] [data-surface-frame-row] [data-frame-identity]",
      ) as HTMLElement;
    await waitFor(() =>
      expect(pill().querySelector('[data-surface-header="title"]')?.textContent).toBe("live:bravo"),
    );
    expect(pill().querySelector('[data-surface-header="avatar"] svg')).not.toBeNull();
    expect(pill().querySelector('[data-icon="ext-logo"]')).toBeNull();

    // The right tab retains its title and uses its own verified avatar.
    const tabs = [...view.container.querySelectorAll('.lens-header-side-tabs [role="tab"]')];
    const rightTab = tabs.find((tab) => tab.textContent?.includes("Stored right title"));
    expect(rightTab).toBeDefined();
    expect(rightTab?.getAttribute("data-lens-size")).toBe("xs");
    expect(rightTab?.querySelector('[data-icon="ext-logo"]')).toBeNull();
    const rightAvatar = rightTab?.querySelector(".lens-pane-tab-avatar");
    expect(rightAvatar).toBeTruthy();
    expect(rightAvatar?.innerHTML).not.toBe(pill().querySelector('[data-surface-header="avatar"] svg')?.innerHTML);
    expect(view.container.querySelector(".lens-header-side-tabs")?.textContent).not.toContain("live:");

    // Nothing written back: the layout carries the stored titles and params only.
    const state = current().layout.state;
    const serialized = serializeLayout(state);
    expect(serialized).not.toContain("live:");
    expect(serialized).not.toContain("seed:");
    expect(serialized).not.toContain("online");
    const mainId = state.regions.main.activeSurfaceId!;
    expect(state.surfaces[mainId]?.title).toBe("Stored main title");
    expect(state.surfaces[mainId]?.params).toEqual({ target: "bravo" });
  });

  it("retires the descriptor with the registration: no extra UI event, once, late calls fenced", async () => {
    const dispose = vi.fn();
    const unsubscribe = vi.fn();
    let notify: () => void = () => undefined;
    let snapshot: { title: string } = { title: "live header" };
    const factory: SurfaceHeaderFactory = vi.fn(() => ({
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        notify = listener;
        return unsubscribe;
      },
      dispose,
    }));
    const register = (headerFactory: SurfaceHeaderFactory) => {
      const extension = registerBundledExtension(
        { id: "lens.c36.lifetime", name: "Lifetime", description: "d", status: "installed", Icon },
        (host) => host.surfaces.register({
          id: "conversation",
          label: "Lifetime",
          description: "d",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          header: "descriptor",
          headerFactory,
          Render: () => null,
        }),
        { source: "manifest" },
      );
      registered.push(extension);
      return extension;
    };
    const extension = register(factory);
    let probe: Probe | null = null;
    const view = render(
      <Shell onProbe={(next) => { probe = next; }}>
        <AppHeader />
      </Shell>,
    );
    act(() => {
      probe!.navigation.to({
        kind: "extension-surface",
        extensionId: extension.id,
        extensionSurfaceId: "conversation",
        params: {},
        title: "Stored",
      });
    });
    await waitFor(() => expect(view.container.textContent).toContain("live header"));
    await act(async () => {
      await registered.pop()!.dispose();
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain("live header");
    act(() => {
      snapshot = { title: "late removed provider" };
      notify();
    });
    expect(view.container.textContent).not.toContain("late removed provider");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("retires the previous registration's descriptor when the contribution is replaced", async () => {
    const firstDispose = vi.fn();
    let firstNotify: () => void = () => undefined;
    let firstSnapshot = { title: "first provider" };
    const register = (headerFactory: SurfaceHeaderFactory) => {
      const extension = registerBundledExtension(
        { id: "lens.c36.replaced", name: "Replaced", description: "d", status: "installed", Icon },
        (host) => host.surfaces.register({
          id: "conversation",
          label: "Replaced",
          description: "d",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          header: "descriptor",
          headerFactory,
          Render: () => null,
        }),
        { source: "manifest" },
      );
      registered.push(extension);
      return extension;
    };
    const extension = register(() => ({
      getSnapshot: () => firstSnapshot,
      subscribe: (listener: () => void) => {
        firstNotify = listener;
        return () => undefined;
      },
      dispose: firstDispose,
    }));
    let probe: Probe | null = null;
    const view = render(
      <Shell onProbe={(next) => { probe = next; }}>
        <AppHeader />
      </Shell>,
    );
    act(() => {
      probe!.navigation.to({
        kind: "extension-surface",
        extensionId: extension.id,
        extensionSurfaceId: "conversation",
        params: {},
        title: "Stored",
      });
    });
    await waitFor(() => expect(view.container.textContent).toContain("first provider"));
    act(() => {
      register(() => ({ getSnapshot: () => ({ title: "second provider" }), subscribe: () => () => undefined }));
    });
    expect(firstDispose).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain("first provider");
    act(() => {
      firstSnapshot = { title: "late first provider" };
      firstNotify();
    });
    expect(view.container.textContent).not.toContain("late first provider");
    expect(firstDispose).toHaveBeenCalledTimes(1);
  });

  it("retires a previous right-rail inspector when a different Brief inspector opens", async () => {
    let probe: Probe | null = null;
    render(
      <Shell onProbe={(next) => { probe = next; }}>
        <AppHeader />
      </Shell>,
    );
    let agentBriefId = "";
    let threadBriefId = "";
    act(() => {
      agentBriefId = probe!.layout.openSurface({
        kind: "extension",
        regionAffinity: "right",
        placement: "tab",
        presentation: "inspector",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-agent-brief",
        surfaceId: "ext:nexus-agent-brief",
        title: "Timber",
      });
    });
    expect(probe!.layout.state.regions.right.activeSurfaceId).toBe(agentBriefId);
    act(() => {
      threadBriefId = probe!.layout.openSurface({
        kind: "extension",
        regionAffinity: "right",
        placement: "tab",
        presentation: "inspector",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-thread-brief",
        surfaceId: "ext:nexus-thread-brief",
        title: "#core-leads",
      });
    });
    await waitFor(() => {
      expect(probe!.layout.state.surfaces[agentBriefId]).toBeUndefined();
      expect(probe!.layout.state.surfaces[threadBriefId]).toBeDefined();
      expect(probe!.layout.state.regions.right.activeSurfaceId).toBe(threadBriefId);
    });
  });
});

describe("the header band over the work area never takes presses meant for the panes", () => {
  // T-910 replaces "a lone main keeps it [the drag area]": a lone main pane
  // now draws its own tab strip and row under the band too (main-v3), so the
  // band is no window-drag area whether main is split or not.
  it("makes the header band over main no window-drag area, alone and split", async () => {
    const extension = registerBundledExtension(
      { id: "lens.t883.split", name: "T883", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({
          id: "chat",
          label: "Chat",
          description: "d",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => <div>chat body</div>,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);
    let probe: Probe | null = null;
    const view = render(
      <Shell onProbe={(next) => { probe = next; }}>
        <AppHeader />
      </Shell>,
    );
    const strip = () => view.container.querySelector(".lens-header-main-strip") as HTMLElement;
    const [first] = buildExtensionSurfaceOpenInputs({
      extensionId: extension.id,
      surfaceId: "chat",
      params: { target: "beacon" },
      regionAffinity: "main",
    });
    let firstId = "";
    act(() => { firstId = probe!.layout.openSurface({ ...first!, navProvenance: markNavDriven("to") }); });
    await waitFor(() => expect(probe!.layout.state.regions.main.activeSurfaceId).toBe(firstId));
    expect(strip().hasAttribute("data-no-drag")).toBe(true);
    expect(view.container.querySelector(".lens-header-frame-seat")).toBeNull();
    const [second] = buildExtensionSurfaceOpenInputs({
      extensionId: extension.id,
      surfaceId: "chat",
      params: { target: "triage" },
      regionAffinity: "main",
    });
    act(() => { probe!.layout.splitSurface(firstId, "row", { ...second!, regionAffinity: "main" }); });
    await waitFor(() => expect(strip().getAttribute("data-main-split")).toBe("true"));
    expect(strip().hasAttribute("data-no-drag")).toBe(true);
  });
});


describe("the header's rail edge lets real presses reach the left rail's spine", () => {
  it("makes the start edge slot (over the spine's Projects button) no window-drag area, with or without a main surface", async () => {
    const extension = registerBundledExtension(
      { id: "lens.t949.main", name: "T949", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({
          id: "page",
          label: "Page",
          description: "d",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => <div>page body</div>,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);
    let probe: Probe | null = null;
    const view = render(
      <Shell onProbe={(next) => { probe = next; }}>
        <AppHeader />
      </Shell>,
    );
    const startSlots = () =>
      Array.from(
        view.container.querySelectorAll<HTMLElement>(".lens-header-edge-slot-start"),
      );
    const expectNoDragOverRail = () => {
      const slots = startSlots();
      expect(slots.length).toBeGreaterThan(0);
      for (const slot of slots) {
        // The slot is inside the header's drag region; only its own no-drag
        // marking keeps the OS from taking presses over the spine.
        expect(slot.closest("[data-tauri-drag-region]")).not.toBeNull();
        expect(slot.hasAttribute("data-no-drag")).toBe(true);
      }
    };
    expectNoDragOverRail();
    const [input] = buildExtensionSurfaceOpenInputs({
      extensionId: extension.id,
      surfaceId: "page",
      params: {},
      regionAffinity: "main",
    });
    act(() => { probe!.layout.openSurface({ ...input!, navProvenance: markNavDriven("to") }); });
    await waitFor(() =>
      expect(probe!.layout.state.regions.main.activeSurfaceId).toBeTruthy(),
    );
    expectNoDragOverRail();
  });
});

const reviewHeader = {
  identity: { title: "Design review" },
  items: [{ id: "notes", kind: "item" as const, label: "Notes", content: <button>Notes</button> }],
};
function ReviewToolbar() {
  useSurfaceHeader(reviewHeader);
  return <div>Mock-up canvas</div>;
}

function openReview() {
  let probe!: Probe;
  const view = render(<Shell onProbe={next => { probe = next; }}><AppHeader /></Shell>);
  function open(kind: "files" | "browser" | "mockups", title: string) {
    act(() => { probe.layout.openSurface({ kind, title, regionAffinity: "right", placement: "tab" }); });
    return probe.layout.state.regions.right.activeSurfaceId!;
  }
  const files = open("files", "Files");
  open("browser", "Browser");
  act(() => probe.layout.focusSurface(files));
  const review = open("mockups", "Mock-ups");
  return { view, files, review, layout: () => probe.layout };
}

it("keeps sibling tabs in the right strip and seats the Mock-ups toolbar below it", () => {
  const { view, files, layout } = openReview();
  const tabs = [...view.container.querySelectorAll('.lens-header-side-tabs [role="tab"]')];
  const tab = (title: string) => tabs.find(el => el.textContent?.includes(title))!;
  expect(tab("Mock-ups").getAttribute("aria-selected")).toBe("true");
  expect(tab("Browser")).toBeDefined();
  // JSDOM does not compute flex widths. The wide review row must never
  // compete with the strip for its width, even when the tabs remain mounted.
  expect(view.getByText("Notes").closest(".lens-header-side-tab-area")).toBeNull();
  expect(view.getByText("Notes").closest('[data-surface-frame="rail"]')).not.toBeNull();
  fireEvent.click(tab("Files"));
  expect(layout().state.regions.right.activeSurfaceId).toBe(files);
});

it("Back returns to the previous right tab while preserving Mock-ups", () => {
  const { files, review, layout } = openReview();
  fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
  expect(layout().state.regions.right.activeSurfaceId).toBe(files);
  expect(layout().state.surfaces[review]).toBeDefined();
});

it("does not refocus a closed return target or discard the review", () => {
  const { view, files, review, layout } = openReview();
  act(() => layout().closeSurface(files));
  fireEvent.click(view.getByRole("button", { name: "Back from Mock-ups" }));
  expect(layout().state.regions.right.mode).not.toBe("open");
  expect(layout().state.surfaces[review]).toBeDefined();
  expect(layout().state.surfaces[files]).toBeUndefined();
});
