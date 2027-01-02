// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createIdFactory, type SurfaceInstance, type SurfaceOpenInput, type WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { usePageTurn } from "../pageTurn";
import { TiledRegion } from "../TiledRegion";
import { pageReadyAhead } from "../pageReadyAhead";

const chatInput = (title: string): SurfaceOpenInput => ({
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  presentation: "chat",
  title,
  params: { target: title },
  chatBinding: {
    resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: `a-${title}`, sessionId: `s-${title}` },
  },
});

const pageInput = (id: string, title: string): SurfaceOpenInput => ({
  kind: "page",
  title,
  params: { contributionId: id },
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeLeafHost(
  renderBody: (surface: SurfaceInstance) => JSX.Element,
) {
  let api!: {
    focus: (id: string) => void;
    openAndFocus: (input: SurfaceOpenInput) => string;
    close: (id: string) => void;
    moveOut: (id: string) => void;
    getState: () => WorkbenchLayoutState;
  };
  function Inner() {
    const port = useLayoutPort();
    const [, bump] = useState(0);
    api = {
      focus: (id) => flushSync(() => { port.focusSurface(id); bump((n) => n + 1); }),
      openAndFocus: (input) => {
        let id = "";
        flushSync(() => {
          id = port.openTab!(input, { asTab: true });
          port.focusSurface(id);
          bump((n) => n + 1);
        });
        return id;
      },
      close: (id) => flushSync(() => { port.closeSurface(id); bump((n) => n + 1); }),
      moveOut: (id) => flushSync(() => { port.moveSurface(id, "right"); bump((n) => n + 1); }),
      getState: () => port.state,
    };
    const tree = port.state.regions.main.tree;
    if (!tree) return null;
    return (
      <TiledRegion
        renderContext={{ regionId: "main", frame: "workspace" } as never}
        node={tree}
        port={port}
        renderSurface={(surface) => renderBody(surface)}
        activeSurfaceId={port.state.activeSurfaceId}
      />
    );
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider>
          <Inner />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { view, getApi: () => api, makeId: createIdFactory() };
}

it("never keeps chat A visible under label B when switching to a cold chat tab", () => {
  const entered: string[] = [];
  const { view, getApi } = makeLeafHost((surface) => (
    <input
      data-testid={`body-${surface.title}`}
      aria-label={`body-${surface.title}`}
      onKeyDown={(e) => {
        if (e.key === "Enter") entered.push(surface.title);
      }}
    />
  ));
  const idA = getApi().openAndFocus(chatInput("chat-a"));
  expect(screen.getByTestId("body-chat-a")).toBeTruthy();

  const idB = getApi().openAndFocus(chatInput("chat-b"));
  expect(idB).not.toBe(idA);
  const frame = view.container.querySelector("[data-surface-frame]") as HTMLElement;
  expect(frame.dataset.surfaceId).toBe(idB);
  expect(view.container.querySelector("[data-testid='body-chat-a']")).toBeNull();
  const inputB = screen.getByTestId("body-chat-b") as HTMLInputElement;
  inputB.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(entered).toEqual(["chat-b"]);
});

it("marks any retained or standing-in non-chat body inert while another tab label is active", () => {
  const { view, getApi } = makeLeafHost((surface) => (
    <div data-testid={`body-${surface.title}`}>{surface.title}</div>
  ));
  const idA = getApi().openAndFocus(pageInput("alpha", "Alpha"));
  const idB = getApi().openAndFocus(pageInput("beta", "Beta"));
  const frame = view.container.querySelector("[data-surface-frame]") as HTMLElement;
  expect(frame.dataset.surfaceId).toBe(idB);

  const panels = [...view.container.querySelectorAll<HTMLElement>("[data-surface-panel-id]")];
  const panelA = panels.find((el) => el.dataset.surfacePanelId === idA);
  if (panelA) {
    expect(panelA.inert).toBe(true);
  }
  expect(idA).not.toBe(idB);
});

it("drops a closed or moved surface immediately instead of falling back to it", async () => {
  const { view, getApi } = makeLeafHost((surface) => (
    <div data-testid={`body-${surface.title}`}>{surface.title}</div>
  ));
  const idA = getApi().openAndFocus(pageInput("alpha", "Alpha"));
  const idB = getApi().openAndFocus(pageInput("beta", "Beta"));
  getApi().focus(idA);
  await vi.waitFor(() =>
    expect(view.container.querySelector(`[data-surface-panel-id='${idA}']`)).toBeTruthy(),
  );

  getApi().close(idA);
  expect(view.container.querySelector(`[data-surface-panel-id='${idA}']`)).toBeNull();
  expect((view.container.querySelector("[data-surface-frame]") as HTMLElement).dataset.surfaceId).not.toBe(idA);

  const idC = getApi().openAndFocus(pageInput("gamma", "Gamma"));
  getApi().focus(idB);
  await vi.waitFor(() =>
    expect(view.container.querySelector(`[data-surface-panel-id='${idB}']`)).toBeTruthy(),
  );
  getApi().moveOut(idB);
  expect(view.container.querySelector(`[data-surface-panel-id='${idB}']`)).toBeNull();
  expect((view.container.querySelector("[data-surface-frame]") as HTMLElement).dataset.surfaceId).not.toBe(idB);
  expect(idC).not.toBe(idB);
});

it("lets a page begin to go with the press on another tab, and brings it back when that tab is not chosen after all", async () => {
  const moves: { page?: string; to: number; reverse: ReturnType<typeof vi.fn> }[] = [];
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value(this: HTMLElement, frames: Keyframe[]) {
    const reverse = vi.fn();
    moves.push({ page: this.dataset.surfacePanelId, to: Number(frames[1]!.opacity), reverse });
    return { reverse, cancel: vi.fn(), finished: Promise.resolve() };
  } });
  function Pane({ wanted, shown }: { wanted: string; shown: string }) {
    const pane = useRef<HTMLDivElement>(null);
    const pressed = usePageTurn(pane, { wanted, shown, tabs: ["a", "b"], on: true });
    return (
      <div ref={pane} onPointerDownCapture={pressed}>
        <div data-pane-tabs=""><button data-surface-tab="a">A</button><button data-surface-tab="b">B</button></div>
        <div data-surface-panel-id={shown} />
      </div>
    );
  }
  try {
    const { rerender } = render(<Pane wanted="a" shown="a" />);
    const b = screen.getByText("B"), last = () => moves.at(-1)!;
    fireEvent.pointerDown(b, { button: 0 });
    expect(last()).toMatchObject({ page: "a" });
    expect(last().to).toBeLessThan(1);
    fireEvent.pointerUp(b);
    await vi.waitFor(() => expect(last().reverse).toHaveBeenCalledTimes(1));

    // B is chosen and still being built when the person goes back to A.
    flushSync(() => rerender(<Pane wanted="b" shown="a" />));
    expect(last().reverse).not.toHaveBeenCalled();
    flushSync(() => rerender(<Pane wanted="a" shown="a" />));
    await vi.waitFor(() => expect(last().reverse).toHaveBeenCalledTimes(1));

    flushSync(() => rerender(<Pane wanted="b" shown="b" />));
    await vi.waitFor(() => expect(last()).toMatchObject({ page: "b", to: 1 }));
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "animate");
  }
});

it("draws a page whose code was fetched ahead at once, without its placeholder", async () => {
  const quiet: (() => void)[] = [];
  vi.stubGlobal("requestIdleCallback", (run: () => void) => quiet.push(run));
  const load = vi.fn(async () => ({ default: () => <p>Board</p> }));
  const Page = pageReadyAhead(load, () => <p>Coming</p>);
  const early = render(<Page />);
  expect(early.container.textContent).toBe("Coming");
  early.unmount();
  quiet.splice(0).forEach((run) => run());
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  await Promise.resolve();
  const drawn: string[] = [];
  const seen = new MutationObserver((changes) => changes.forEach((change) => change.addedNodes.forEach((node) => drawn.push(node.textContent ?? ""))));
  const host = document.body.appendChild(document.createElement("div"));
  seen.observe(host, { childList: true, subtree: true });
  render(<Page />, { container: host });
  await vi.waitFor(() => expect(host.textContent).toBe("Board"));
  await Promise.resolve();
  expect(drawn).not.toContain("Coming");
  seen.disconnect();
});
