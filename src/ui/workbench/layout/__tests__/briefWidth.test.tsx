// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory, openSurface, resizeRegion } from "@/ui/workbench/protocol";
import { TiledLayout } from "../TiledLayout";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("holds a brief at its own width and gives another tab back the one it had", () => {
  const ids = createIdFactory();
  const right = { regionAffinity: "right", placement: "tab" } as const;
  const files = openSurface(createDefaultLayout(ids), { kind: "files", title: "Files", ...right }, ids);
  const brief = openSurface(resizeRegion(files.state, "right", 0.5), { kind: "logs", title: "Brief", presentation: "inspector", ...right }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={() => null} />;
  }
  const { container } = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={brief.state}><Workbench /></LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  const side = () => container.querySelector<HTMLElement>(".lens-tiled-side")!;
  const beside = () => side().previousElementSibling as HTMLElement;
  expect(side().getAttribute("style")).toContain("var(--lens-rail-brief-width)");
  expect(beside().getAttribute("role")).toBeNull();
  expect(beside().className).toContain("lens-tile-split-handle");

  act(() => layout.focusSurface(files.surfaceId));
  expect(side().style.flexBasis || side().style.flex).toContain("50%");
  expect(beside().getAttribute("role")).toBe("separator");
});
