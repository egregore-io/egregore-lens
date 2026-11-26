// @vitest-environment jsdom
// Side-panel tab titles through the real header strip and layout store. The
// tab label is the pane's instance title (C36 keeps that source); a New pane
// pick that resolves to an EXISTING pane must not overwrite that title with
// the picker entry's generic label (C14 I9).
import { act, cleanup, fireEvent, render } from "@testing-library/react";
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
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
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
    const layout = useLayoutPort();
    useSurfaceFrameHotkeys(layout);
    onLayout(layout);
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
    act(() => current().updateSurfaceParams(first, { target: "trisha" }, { title: "trisha" }));
    expect(tabLabels(view.container)).toEqual(["trisha"]);

    const second = pickFromNewPane(current);

    // The region's dedupe still focuses the existing pane (one tab) ...
    expect(second).toBe(first);
    expect(current().state.regions.right.activeSurfaceId).toBe(first);
    expect(current().state.surfaces[first]?.params).toEqual({ target: "trisha" });
    // ... and it keeps its own title instead of the picker entry label.
    expect(current().state.surfaces[first]?.title).toBe("trisha");
    expect(tabLabels(view.container)).toEqual(["trisha"]);
  });

  it("shows the instance title given at open, else the surface label", () => {
    const { view, current } = mount();
    openChooser(current, { title: "ada", target: "ada" });
    openChooser(current, { target: "untitled" });
    expect(tabLabels(view.container)).toEqual(["ada", "Chooser label"]);
  });

  it("gives two panes of the same surface their own titles, and follows a retitle", () => {
    const { view, current } = mount();
    const ada = openChooser(current, { title: "ada", target: "ada" });
    openChooser(current, { title: "bob", target: "bob" });
    expect(tabLabels(view.container)).toEqual(["ada", "bob"]);

    act(() => current().updateSurfaceParams(ada, { target: "ada" }, { title: "ada (renamed)" }));
    expect(tabLabels(view.container)).toEqual(["ada (renamed)", "bob"]);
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
      openChooser(current, { title: "ada", target: "ada" });
      openChooser(current, { title: "T-7 · Untitled action", target: "t7" });
      expect(scrolled.at(-1)).toBe("T-7 · Untitled action");
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});

describe("keyboard focus on an inactive right-rail tab", () => {
  it.each([
    { selected: "Logs A", focused: "Terminal B", locked: false },
    { selected: "Terminal B", focused: "Logs A", locked: false },
    { selected: "Logs A", focused: "Terminal B", locked: true },
  ])("keeps $selected when Ctrl+W is pressed on $focused (locked: $locked)", ({ selected, focused, locked }) => {
    const { view, current } = mount();
    const ids: Record<string, string> = {};
    act(() => {
      ids["Logs A"] = current().openSurface({ kind: "logs", title: "Logs A", regionAffinity: "right", placement: "tab" });
      ids["Terminal B"] = current().openSurface({
        kind: "terminal", title: "Terminal B", regionAffinity: "right", placement: "tab",
        surfaceId: "terminal-b",
        closePolicy: locked ? "locked" : "close-leaf",
        exit: locked ? { kind: "close-surface", surfaceId: "terminal-b" } : undefined,
      });
    });
    const selectedTab = view.getByRole("tab", { name: new RegExp(selected) });
    const focusedTab = view.getByRole("tab", { name: new RegExp(focused) });
    fireEvent.click(selectedTab);
    act(() => focusedTab.focus());

    expect(document.activeElement).toBe(focusedTab);
    expect(selectedTab.getAttribute("aria-selected")).toBe("true");
    expect(focusedTab.getAttribute("aria-selected")).toBe("false");
    expect(current().state.activeSurfaceId).toBe(ids[selected]);
    expect(current().state.regions.right.activeSurfaceId).toBe(ids[selected]);
    expect(view.queryByRole("menu")).toBeNull();
    if (locked) expect(current().state.surfaces[ids[focused]].closePolicy).toBe("locked");

    fireEvent.keyDown(document.activeElement!, { key: "w", ctrlKey: true });
    expect(current().state.surfaces[ids[selected]]).toBeDefined();
    expect(current().state.regions.right.activeSurfaceId).toBe(ids[selected]);
    if (locked) {
      expect(current().state.surfaces[ids[focused]]?.closePolicy).toBe("locked");
      expect(view.getByRole("tab", { name: new RegExp(focused) })).toBe(focusedTab);
    } else {
      expect(current().state.surfaces[ids[focused]]).toBeUndefined();
      expect(view.queryByRole("tab", { name: new RegExp(focused) })).toBeNull();
    }
  });
});
