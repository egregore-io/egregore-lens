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
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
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
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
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
              <SettingsProvider>
                <NavigationProvider>
                  <LayoutReader />
                  {children}
                </NavigationProvider>
              </SettingsProvider>
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

function mount(children?: ReactNode) {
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
      {children}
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

function LayoutBodies() {
  const layout = useLayoutPort();
  return <TiledLayout port={layout} renderSurface={surface => (
    <article key={surface.id} aria-label={surface.title} data-body-id={surface.id}>{surface.title} body</article>
  )} />;
}

type RailTab = "Brief" | "Notes" | "Logs" | "Terminal";

function mountRailTabs(third: "Logs" | "Terminal", locked = false) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const { view, current } = mount(<LayoutBodies />);
  const tab = (title: RailTab) => view.getByRole("tab", { name: title === "Brief" ? "Session" : new RegExp(title) });
  const body = (title: RailTab) => view.getByRole("article", { name: title });
  // v23 B-077: no chat session in main, no ⓘ Brief tab in the strip.
  expect(view.queryByRole("tab", { name: "Session" })).toBeNull();
  act(() => {
    const mainChat = current().state.regions.main.activeSurfaceId!;
    current().updateSurfaceParams(mainChat, { sessionId: "s_rail" });
  });
  fireEvent.click(tab("Brief"));
  const brief = current().state.regions.right.activeSurfaceId!;
  expect(current().state.surfaces[brief]).toMatchObject({ presentation: "inspector", sessionId: "s_rail" });
  expect(body("Brief").getAttribute("data-body-id")).toBe(brief);
  const ids: Partial<Record<RailTab, string>> = { Brief: brief };
  act(() => {
    ids.Notes = current().openSurface({ kind: "events", title: "Notes", regionAffinity: "right", placement: "tab" });
    ids[third] = current().openSurface({
      kind: third === "Logs" ? "logs" : "terminal", title: third, surfaceId: "third-pane",
      regionAffinity: "right", placement: "tab", ...(locked ? {
        closePolicy: "locked", exit: { kind: "close-surface", surfaceId: "third-pane" },
      } : {}),
    });
  });
  expect(surfaceIdsInTree(current().state.regions.right.tree)).toEqual([brief, ids.Notes, ids[third]]);
  return { current, view, tab, body, ids };
}

describe("right rail tab shortcuts with three panes open", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["Notes", "Brief", "Logs", false],
    ["Brief", "Notes", "Logs", false],
    ["Notes", "Logs", "Logs", false],
    ["Logs", "Notes", "Logs", false],
    ["Notes", "Terminal", "Terminal", false],
    ["Terminal", "Notes", "Terminal", false],
    ["Notes", "Terminal", "Terminal", true],
  ] as const)("preserves %s when Ctrl+W targets inactive %s (third %s, locked %s)", (selected, focused, third, locked) => {
    const { current, view, tab, body, ids } = mountRailTabs(third, locked);
    fireEvent.click(tab(selected));
    expect([...view.container.querySelectorAll('.lens-header-side-tabs [aria-selected="true"]')]).toEqual([tab(selected)]);
    const selectedBody = body(selected);
    expect(selectedBody.getAttribute("data-body-id")).toBe(ids[selected]);
    // JSDOM does not traverse Tab stops. Move DOM focus without activating the tab.
    const inactiveTab = tab(focused);
    act(() => inactiveTab.focus());
    expect(document.activeElement).toBe(inactiveTab);
    expect(inactiveTab.getAttribute("aria-selected")).toBe("false");
    expect(tab(selected).getAttribute("aria-selected")).toBe("true");
    expect(view.queryByRole("menu")).toBeNull();
    const before = surfaceIdsInTree(current().state.regions.right.tree);

    fireEvent.keyDown(document.activeElement!, { key: "w", ctrlKey: true });

    const state = current().state;
    const after = surfaceIdsInTree(state.regions.right.tree);
    expect(after).toEqual(locked ? before : before.filter(id => id !== ids[focused]));
    if (locked) expect(state.surfaces[ids[focused]!]?.closePolicy).toBe("locked");
    else expect(state.surfaces[ids[focused]!]).toBeUndefined();
    expect(state.regions.right.activeSurfaceId).toBe(ids[selected]);
    expect(state.activeSurfaceId).toBe(ids[selected]);
    expect(tab(selected).getAttribute("aria-selected")).toBe("true");
    expect(body(selected)).toBe(selectedBody);
    expect(selectedBody.textContent).toBe(selected + " body");
  });

  it("declines the Session launcher shortcut when no inspector exists", () => {
    const { current, view, body, tab, ids } = mountRailTabs("Logs");
    fireEvent.click(tab("Brief"));
    act(() => current().closeSurface(ids.Brief!));
    fireEvent.click(tab("Notes"));
    const selectedBody = body("Notes");
    const launcher = tab("Brief");
    expect(launcher.hasAttribute("disabled")).toBe(false);
    act(() => launcher.focus());
    fireEvent.keyDown(document.activeElement!, { key: "w", ctrlKey: true });
    expect(view.queryByRole("menu")).toBeNull();
    expect(surfaceIdsInTree(current().state.regions.right.tree)).toEqual([ids.Notes, ids.Logs]);
    expect(current().state.regions.right.activeSurfaceId).toBe(ids.Notes);
    expect(body("Notes")).toBe(selectedBody);
  });

  it.each(["Brief", "Notes", "Logs", "Terminal"] as const)(
    "closes the selected %s from New pane while another region is active", (selected) => {
      const third = selected === "Terminal" ? "Terminal" : "Logs";
      const { current, view, body, tab, ids } = mountRailTabs(third);
      fireEvent.click(tab(selected));
      const main = current().state.regions.main.activeSurfaceId!;
      act(() => current().focusSurface(main));
      const add = view.getByRole("button", { name: "New pane" });
      act(() => add.focus());
      expect(current().state.activeSurfaceId).toBe(main);
      expect(current().state.regions.right.activeSurfaceId).toBe(ids[selected]);

      fireEvent.keyDown(add, { key: "w", ctrlKey: true });
      const state = current().state;
      const remaining = (["Brief", "Notes", third] as const).filter(title => title !== selected);
      expect(surfaceIdsInTree(state.regions.right.tree)).toEqual(remaining.map(title => ids[title]));
      expect(state.surfaces[main]).toBeDefined();
      expect(state.surfaces[ids[selected]!]).toBeUndefined();
      const fallback = remaining.find(title => ids[title] === state.regions.right.activeSurfaceId);
      expect(fallback).toBeDefined();
      expect(body(fallback!).getAttribute("data-body-id")).toBe(ids[fallback!]);
    },
  );

  it("closes the selected pane from neutral focus and displays its surviving replacement", () => {
    const { current, body, tab, ids } = mountRailTabs("Logs");
    fireEvent.click(tab("Notes"));
    expect(body("Notes").getAttribute("data-body-id")).toBe(ids.Notes);
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "w", ctrlKey: true });
    const state = current().state;
    expect(surfaceIdsInTree(state.regions.right.tree)).toEqual([ids.Brief, ids.Logs]);
    expect(state.surfaces[ids.Notes!]).toBeUndefined();
    const fallback = state.regions.right.activeSurfaceId!;
    expect([ids.Brief, ids.Logs]).toContain(fallback);
    const title = fallback === ids.Brief ? "Brief" : "Logs";
    expect(body(title).getAttribute("data-body-id")).toBe(fallback);
    expect(tab(title).getAttribute("aria-selected")).toBe("true");
  });
});
