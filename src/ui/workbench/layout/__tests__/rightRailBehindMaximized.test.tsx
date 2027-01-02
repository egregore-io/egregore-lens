// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { railStripSeatSurface } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
import { useSurfaceVisible } from "../surfaceVisibility";
import { TiledLayout } from "../TiledLayout";

//: with the chat expanded, the Files rail's toolbar painted
// over it (and took the Restore click) while its body stayed hidden. The
// regions an expanded pane covers are hidden and inert as a whole, and the
// rail's header seat is not drawn for a pane that is not on screen.

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Pane({ id, title }: { id: string; title: string }) {
  return <div data-pane={id} data-seen={useSurfaceVisible()}>{title}</div>;
}

function mount() {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const files = openSurface(base, {
    kind: "files", title: "Files", regionAffinity: "right", placement: "tab", cardinality: 1,
  }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <Pane id={surface.id} title={surface.title} />} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={files.state}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { view, filesId: files.surfaceId, get layout() { return layout; } };
}

it("hides and disables the right rail while the centre pane is expanded, and restores it", () => {
  const harness = mount();
  const side = () => harness.view.container.querySelector<HTMLElement>(".lens-tiled-side")!;
  const main = () => harness.view.container.querySelector<HTMLElement>(".lens-tiled-main")!;
  expect(side().hasAttribute("data-behind-maximized")).toBe(false);
  expect(railStripSeatSurface(harness.layout)?.id).toBe(harness.filesId);

  const chatId = harness.layout.state.regions.main.activeSurfaceId!;
  act(() => harness.layout.maximizeSurface(chatId));
  expect(side().hasAttribute("data-behind-maximized")).toBe(true);
  expect(side().inert).toBe(true);
  expect(main().hasAttribute("data-behind-maximized")).toBe(false);
  expect(railStripSeatSurface(harness.layout)).toBeNull();

  act(() => harness.layout.restoreMaximizedSurface());
  expect(side().hasAttribute("data-behind-maximized")).toBe(false);
  expect(side().inert).toBe(false);
  expect(railStripSeatSurface(harness.layout)?.id).toBe(harness.filesId);
});

it("hides the centre, not the rail, while a rail pane is expanded", () => {
  const harness = mount();
  act(() => harness.layout.maximizeSurface(harness.filesId));
  const side = harness.view.container.querySelector<HTMLElement>(".lens-tiled-side")!;
  const main = harness.view.container.querySelector<HTMLElement>(".lens-tiled-main")!;
  expect(side.hasAttribute("data-behind-maximized")).toBe(false);
  expect(main.hasAttribute("data-behind-maximized")).toBe(true);
  expect(main.inert).toBe(true);
});

it("keeps an expanded pane's Restore capsule open at rest, and lets it fold again once restored", () => {
  const harness = mount();
  const chatId = harness.layout.state.regions.main.activeSurfaceId!;
  const capsule = () => harness.view.container.querySelector<HTMLElement>(
    `.lens-tiled-content-row > .lens-tiled-main [data-frame-general]`,
  ) ?? harness.view.container.querySelector<HTMLElement>(`[data-surface-id="${chatId}"] [data-frame-general]`);
  act(() => harness.layout.maximizeSurface(chatId));
  const layer = harness.view.container.querySelector<HTMLElement>(".lens-tile-maximized-layer")!;
  const expanded = layer.querySelector<HTMLElement>("[data-frame-general]")!;
  expect(expanded.getAttribute("data-always-visible")).toBe("true");
  expect(expanded.querySelector('[aria-label="Restore"]')).not.toBeNull();
  act(() => harness.layout.restoreMaximizedSurface());
  expect(capsule()?.getAttribute("data-always-visible")).toBeNull();
});

it("tells a pane that nobody sees it while another one stands large", () => {
  const harness = mount();
  const seen = (id: string) => harness.view.container.querySelector(`[data-pane="${id}"]`)!.getAttribute("data-seen");
  const chatId = harness.layout.state.regions.main.activeSurfaceId!;
  expect([seen(chatId), seen(harness.filesId)]).toEqual(["true", "true"]);
  act(() => harness.layout.maximizeSurface(chatId));
  expect([seen(chatId), seen(harness.filesId)]).toEqual(["true", "false"]);
  act(() => harness.layout.restoreMaximizedSurface());
  expect(seen(harness.filesId)).toBe("true");
});
