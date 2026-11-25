// @vitest-environment jsdom
// Side-panel tab titles through the real header strip and layout store. The
// tab label is the pane's instance title (C36 keeps that source); a New pane
// pick that resolves to an EXISTING pane must not overwrite that title with
// the picker entry's generic label (C14 I9).
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { LayoutMaxProvider, LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import {
  panePickerOpenInput,
  type PanePickerContribution,
} from "@/ui/workbench/protocol/panePickerContribution";
import { AppHeader } from "./AppHeader";

const EXTENSION = "lens.tab-title";
const runtime = createTestRuntime();
const registered: RegisteredExtension[] = [];
const Icon: ComponentType<{ className?: string }> = ({ className }) => (
  <svg data-icon="ext-logo" className={className} />
);
afterEach(async () => {
  cleanup();
  while (registered.length > 0) await registered.pop()?.dispose();
});

type Layout = ReturnType<typeof useLayoutPort>;

function Shell({ children, onLayout }: { children: ReactNode; onLayout: (layout: Layout) => void }) {
  function LayoutReader() {
    onLayout(useLayoutPort());
    return null;
  }
  return (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider ephemeral>
              <LayoutMaxProvider>
                <SettingsProvider>
                  <NavigationProvider>
                    <LayoutReader />
                    {children}
                  </NavigationProvider>
                </SettingsProvider>
              </LayoutMaxProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

function mount() {
  registered.push(
    registerBundledExtension(
      { id: EXTENSION, name: "Tab title", description: "d", status: "installed", Icon },
      (host) => {
        host.surfaces.register({
          id: "chooser",
          label: "Chooser label",
          description: "d",
          preferredChrome: "inspector",
          preferredSlot: "right",
          Render: () => <div>chooser body</div>,
        });
      },
      { source: "manifest" },
    ),
  );
  let layout: Layout | null = null;
  const view = render(
    <Shell onLayout={(next) => { layout = next; }}>
      <AppHeader />
    </Shell>,
  );
  const current = () => {
    if (!layout) throw new Error("layout not mounted");
    return layout;
  };
  return { view, current };
}

const entry: PanePickerContribution = {
  id: `plugin:${EXTENSION}:chooser`,
  owner: `plugin:${EXTENSION}`,
  title: "Picker entry",
  open: { surfaceId: "chooser", defaultRegion: "right" },
};

function pickFromNewPane(current: () => Layout): string {
  act(() => {
    current().openSurface({ kind: "picker", title: "New pane", placement: "tab", regionAffinity: "right" });
  });
  const state = current().state;
  const pickerId = surfaceIdsInTree(state.regions.right.tree).find(
    (id) => state.surfaces[id]?.kind === "picker",
  )!;
  let opened = "";
  act(() => {
    opened = current().convertSurface(pickerId, panePickerOpenInput(entry));
  });
  return opened;
}

function openChooser(current: () => Layout, options: { title?: string; target?: string } = {}) {
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId: EXTENSION,
    surfaceId: "chooser",
    params: options.target ? { target: options.target } : {},
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.target
      ? { chatBinding: { resolverId: "lens.tab-title.resolver", target: { target: options.target } } }
      : {}),
  });
  let id = "";
  act(() => {
    id = current().openSurface(input!);
  });
  return id;
}

function tabLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.lens-header-side-tabs [role="tab"]')]
    .filter((tab) => tab.getAttribute("aria-label") !== "Session")
    .map((tab) => tab.textContent ?? "");
}

describe("side-panel tab titles", () => {
  it("keeps a pane's own title when New pane picks its entry again", () => {
    const { view, current } = mount();
    const first = pickFromNewPane(current);
    expect(tabLabels(view.container)).toEqual(["Picker entry"]);
    // The pane retargets itself and names its subject (e.g. an agent).
    act(() => current().updateSurfaceParams(first, { target: "triage" }, { title: "triage" }));
    expect(tabLabels(view.container)).toEqual(["triage"]);

    const second = pickFromNewPane(current);

    // The region's dedupe still focuses the existing pane (one tab) ...
    expect(second).toBe(first);
    expect(current().state.regions.right.activeSurfaceId).toBe(first);
    expect(current().state.surfaces[first]?.params).toEqual({ target: "triage" });
    // ... and it keeps its own title instead of the picker entry label.
    expect(current().state.surfaces[first]?.title).toBe("triage");
    expect(tabLabels(view.container)).toEqual(["triage"]);
  });

  it("shows the instance title given at open, else the surface label", () => {
    const { view, current } = mount();
    openChooser(current, { title: "alpha", target: "alpha" });
    openChooser(current, { target: "untitled" });
    expect(tabLabels(view.container)).toEqual(["alpha", "Chooser label"]);
  });

  it("gives two panes of the same surface their own titles, and follows a retitle", () => {
    const { view, current } = mount();
    const specialist = openChooser(current, { title: "alpha", target: "alpha" });
    openChooser(current, { title: "bravo", target: "bravo" });
    expect(tabLabels(view.container)).toEqual(["alpha", "bravo"]);

    act(() => current().updateSurfaceParams(specialist, { target: "alpha" }, { title: "alpha (renamed)" }));
    expect(tabLabels(view.container)).toEqual(["alpha (renamed)", "bravo"]);
  });

  it("ellipsises a long title visually and keeps it whole for the close label", () => {
    const { view, current } = mount();
    const long = `agent-${"x".repeat(200)}`;
    openChooser(current, { title: long, target: "long" });
    const tab = [...view.container.querySelectorAll('.lens-header-side-tabs [role="tab"]')].find(
      (candidate) => candidate.textContent === long,
    )!;
    expect(tab.querySelector(".u-truncate")?.textContent).toBe(long);
    expect(tab.querySelector(`[aria-label="Close ${long}"]`)).not.toBeNull();
  });

  // A ticket opened from the board lands as the newest tab, often past the
  // strip's edge: the strip brings the active tab into view, so the panel
  // never seems to show an older tab's name (hand check 2026-11-25).
  it("brings the active tab into view when it changes", () => {
    const scrolled: string[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) { scrolled.push(this.textContent ?? ""); });
    try {
      const { current } = mount();
      openChooser(current, { title: "alpha", target: "alpha" });
      openChooser(current, { title: "T-7 · Untitled action", target: "t7" });
      expect(scrolled.at(-1)).toBe("T-7 · Untitled action");
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});
