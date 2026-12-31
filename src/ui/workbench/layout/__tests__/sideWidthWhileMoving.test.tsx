// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";
import { holdDrawing } from "../edgeMoves";
import { TiledLayout } from "../TiledLayout";

let left = 700;
beforeEach(() => {
  left = 700;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("lens-tiled-side") ? new DOMRect(left, 0, 300, 600) : new DOMRect(0, 0, 1000, 600);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); });

it("a side on its way is not measured where it is for a moment, or its tabs would have no room", async () => {
  let layout!: ReturnType<typeof useLayoutPort>;
  function Panes() {
    layout = useLayoutPort();
    return <TiledLayout port={layout} renderSurface={(surface) => <div>{surface.title}</div>} />;
  }
  const { container } = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Panes /></LayoutStoreProvider></WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  act(() => { layout.openSurface({ kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }); });
  await frame();
  const width = () => container.querySelector<HTMLElement>(".lens-tiled-side")!.style.getPropertyValue("--side-panel-width-px");
  const stands = width();
  expect(Number.parseFloat(stands)).toBeGreaterThanOrEqual(300);

  left = 980;
  const release = holdDrawing();
  act(() => beginMovement()());
  await frame();
  expect(width()).toBe(stands);

  release();
  act(() => beginMovement()());
  await frame();
  expect(width()).not.toBe(stands);
});
