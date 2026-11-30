// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import { createDefaultLayout, createIdFactory, floatSurface, openSurface, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { SurfaceTabMenu } from "@/ui/workbench/frame/SurfaceTabMenu";
import { TiledLayout } from "../TiledLayout";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountPanes(placement: "tab" | "split" = "tab", floatTerminal = false) {
  const regionAffinity = placement === "tab" ? "right" : "bottom";
  const ids = createIdFactory();
  const logs = openSurface(createDefaultLayout(ids), {
    kind: "logs", title: "Logs A", regionAffinity, placement,
  }, ids);
  const terminal = openSurface(logs.state, {
    kind: "terminal", title: "Terminal B", regionAffinity, placement,
  }, ids);
  const initialLayout = floatTerminal ? floatSurface(terminal.state, terminal.surfaceId, ids) : terminal.state;
  let layout!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    layout = useLayoutPort();
    useSurfaceFrameHotkeys(layout);
    const tab = layout.state.surfaces[terminal.surfaceId];
    return <>
      {tab && layout.state.regions.right.activeSurfaceId === tab.id && (
        <SurfaceTabMenu surface={tab} port={layout}>
          <button type="button">Terminal tab</button>
        </SurfaceTabMenu>
      )}
      <TiledLayout port={layout} renderSurface={surface => <input aria-label={surface.title} />} />
    </>;
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={initialLayout}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return { get state() { return layout.state; }, terminal: terminal.surfaceId, logs: logs.surfaceId };
}

it.each([
  ["row", "Escape"],
  ["menu", "Control+w"],
  ["tab menu", "Escape"],
  ["chord", "Escape"],
])("moves actual focus through %s Pop out and %s return without touching the sibling", async (entry, close) => {
  const panes = mountPanes();
  const row = document.querySelector<HTMLElement>('[data-surface-frame="rail"]')!;
  if (entry === "row") {
    const button = within(row).getByRole("button", { name: "Pop out" });
    button.focus();
    fireEvent.click(button);
  } else if (entry === "menu" || entry === "tab menu") {
    if (entry === "menu") {
      const more = within(row).getByRole("button", { name: "More for Terminal B" });
      more.focus();
      fireEvent.keyDown(more, { key: "Enter" });
    } else {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Terminal tab" }));
    }
    const menu = await screen.findByRole("menu");
    const pop = within(menu).getByText("Pop out").closest<HTMLElement>('[role="menuitem"]')!;
    pop.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    // Radix returns focus when its menu's focus scope unmounts on the next task.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  } else {
    screen.getByRole("textbox", { name: "Terminal B" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "k", ctrlKey: true });
    fireEvent.keyDown(document.activeElement!, { key: "f", ctrlKey: true });
  }
  const floating = document.querySelector<HTMLElement>("[data-floating-overlay]")!;
  expect(floating?.dataset.surfaceId).toBe(panes.terminal);
  expect(floating.contains(document.activeElement)).toBe(true);
  expect(panes.state.activeSurfaceId).toBe(panes.terminal);

  fireEvent.keyDown(document.activeElement!, close === "Escape" ? { key: "Escape" } : { key: "w", ctrlKey: true });
  expect(panes.state.floating).toHaveLength(0);
  expect(panes.state.activeSurfaceId).toBe(panes.terminal);
  expect(surfaceIdsInTree(panes.state.regions.right.tree)).toEqual(expect.arrayContaining([panes.terminal, panes.logs]));
  expect(document.activeElement?.closest<HTMLElement>('[data-surface-frame="rail"]')?.dataset.surfaceId).toBe(panes.terminal);
});

it.each([
  ["Logs A", "Terminal B", false],
  ["Terminal B", "Logs A", false],
  ["Logs A", "Terminal B", true],
  ["Terminal B", "Logs A", true],
] as const)("clicking %s then focusing %s directs Close to the focused pane (terminal floated: %s)", (clicked, keyboard, floating) => {
  const panes = mountPanes("split", floating);
  const body = screen.getByRole("textbox", { name: clicked });
  const clickedId = clicked === "Logs A" ? panes.logs : panes.terminal;
  const keyboardId = keyboard === "Logs A" ? panes.logs : panes.terminal;
  fireEvent.mouseDown(body);
  act(() => body.focus());
  expect(panes.state.activeSurfaceId).toBe(clickedId);

  const frame = document.querySelector<HTMLElement>(`[data-surface-frame][data-surface-id="${keyboardId}"]`)!;
  const overlay = keyboard === "Terminal B" && floating;
  // JSDOM does not perform the browser's Tab traversal. Focus the control
  // directly without firing a pointer event, then dispatch to the focused node.
  const button = within(frame).getByRole("button", { name: overlay ? "Close" : `More for ${keyboard}` });
  act(() => button.focus());
  fireEvent.keyDown(document.activeElement!, { key: "w", ctrlKey: true });
  expect(panes.state.surfaces[clickedId]).toBeDefined();
  if (overlay) {
    expect(panes.state.floating).toHaveLength(0);
    expect(surfaceIdsInTree(panes.state.regions.bottom.tree)).toContain(keyboardId);
  } else {
    expect(panes.state.surfaces[keyboardId]).toBeUndefined();
    expect(panes.state.floating).toHaveLength(floating ? 1 : 0);
  }
});

it("expands the pane whose More button received keyboard focus when starting a chord", () => {
  const panes = mountPanes("split");
  const body = screen.getByRole("textbox", { name: "Logs A" });
  fireEvent.mouseDown(body);
  act(() => body.focus());
  const more = screen.getByRole("button", { name: "More for Terminal B" });
  act(() => more.focus());
  fireEvent.keyDown(document.activeElement!, { key: "k", ctrlKey: true });
  fireEvent.keyDown(document.activeElement!, { key: "m", ctrlKey: true });
  expect(panes.state.maximized?.surfaceId).toBe(panes.terminal);
});

it("focuses and highlights the single expanded copy when revealing the maximized pane", () => {
  const panes = mountPanes("split");
  const input = screen.getByRole("textbox", { name: "Terminal B" });
  act(() => input.focus());
  fireEvent.keyDown(input, { key: "k", ctrlKey: true });
  fireEvent.keyDown(input, { key: "m", ctrlKey: true });
  expect(panes.state.maximized?.surfaceId).toBe(panes.terminal);

  const frames = Array.from(document.querySelectorAll(
    `[data-surface-frame][data-surface-id="${panes.terminal}"]`,
  ));
  expect(frames).toHaveLength(1);
  const expanded = frames[0];
  expect(expanded?.closest(".lens-tile-maximized-layer")).not.toBeNull();
  expect(screen.getAllByRole("textbox", { name: "Terminal B" })).toHaveLength(1);

  act(() => notifySurfaceRevealed(panes.terminal));

  expect(document.activeElement).toBe(expanded);
  expect(expanded?.hasAttribute("data-surface-revealed")).toBe(true);
  expect(panes.state.maximized?.surfaceId).toBe(panes.terminal);
});

it("preserves local pane draft state without remounting across Expand and Restore", () => {
  const panes = mountPanes("split");
  const input = screen.getByRole("textbox", { name: "Terminal B" }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "unsaved draft" } });
  expect(input.value).toBe("unsaved draft");

  act(() => input.focus());
  fireEvent.keyDown(input, { key: "k", ctrlKey: true });
  fireEvent.keyDown(input, { key: "m", ctrlKey: true });
  expect(panes.state.maximized?.surfaceId).toBe(panes.terminal);

  const expandedInput = screen.getByRole("textbox", { name: "Terminal B" }) as HTMLInputElement;
  expect(expandedInput).toBe(input);
  expect(expandedInput.value).toBe("unsaved draft");
  fireEvent.change(expandedInput, { target: { value: "unsaved draft + more" } });

  act(() => expandedInput.focus());
  fireEvent.keyDown(expandedInput, { key: "k", ctrlKey: true });
  fireEvent.keyDown(expandedInput, { key: "m", ctrlKey: true });
  expect(panes.state.maximized).toBeNull();

  const restoredInput = screen.getByRole("textbox", { name: "Terminal B" }) as HTMLInputElement;
  expect(restoredInput).toBe(input);
  expect(restoredInput.value).toBe("unsaved draft + more");
});

it("keeps an expanded right-rail draft mounted across real rail tab switches and closeRegion/restoreRegion", () => {
  const ids = createIdFactory();
  const first = openSurface(createDefaultLayout(ids), {
    kind: "logs",
    title: "Editor Draft",
    regionAffinity: "right",
    placement: "tab",
  }, ids);
  const second = openSurface(first.state, {
    kind: "terminal",
    title: "Right Logs",
    regionAffinity: "right",
    placement: "tab",
  }, ids);
  const initialLayout = {
    ...second.state,
    activeRegionId: "right" as const,
    activeSurfaceId: first.surfaceId,
    regions: {
      ...second.state.regions,
      right: { ...second.state.regions.right, activeSurfaceId: first.surfaceId },
    },
  };
  let layout!: ReturnType<typeof useLayoutPort>;
  let mountCount = 0;
  function EditorStub({ title }: { title: string }) {
    useState(() => {
      if (title === "Editor Draft") mountCount += 1;
      return true;
    });
    return <input aria-label={title} defaultValue="" />;
  }
  function Host() {
    layout = useLayoutPort();
    return (
      <TiledLayout
        port={layout}
        renderSurface={(surface) => <EditorStub title={surface.title} />}
      />
    );
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={initialLayout}>
          <Host />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );

  const editorInput = screen.getByRole("textbox", { name: "Editor Draft" }) as HTMLInputElement;
  fireEvent.change(editorInput, { target: { value: "rail draft" } });
  expect(editorInput.value).toBe("rail draft");
  expect(mountCount).toBe(1);

  // Expand the right-rail editor through the real layout port.
  act(() => {
    layout.maximizeSurface(first.surfaceId);
  });
  expect(layout.state.maximized?.surfaceId).toBe(first.surfaceId);
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("rail draft");
  expect(mountCount).toBe(1);

  // Switch the right-rail active tab to the sibling while expanded: draft must survive.
  act(() => {
    layout.focusSurface(second.surfaceId);
  });
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("rail draft");
  expect(mountCount).toBe(1);

  // Real Hide Right Rail action (`layout.closeRegion("right")`), which moves
  // `right.tree` to `right.previousTree` and sets `right.tree = null`: draft
  // must stay mounted on the exact same DOM node without falling back to a fresh mount.
  act(() => {
    layout.closeRegion("right");
  });
  expect(layout.state.regions.right.mode).toBe("closed");
  expect(layout.state.regions.right.tree).toBeNull();
  expect(layout.state.regions.right.previousTree).not.toBeNull();
  expect(layout.state.maximized?.surfaceId).toBe(first.surfaceId);
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("rail draft");
  expect(mountCount).toBe(1);

  // Re-opening the right rail while still expanded also keeps the exact same fiber.
  act(() => {
    layout.restoreRegion("right");
  });
  expect(layout.state.regions.right.mode).toBe("open");
  expect(layout.state.regions.right.tree).not.toBeNull();
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("rail draft");
  expect(mountCount).toBe(1);

  // Restoring from expanded keeps the draft intact as well.
  act(() => {
    layout.focusSurface(first.surfaceId);
    layout.restoreMaximizedSurface();
  });
  expect(layout.state.maximized).toBeNull();
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("rail draft");
  expect(mountCount).toBe(1);
});

it("preserves draft when clicking visible Restore before reopening a hidden right rail, and routes Close/shortcuts to the visible expanded pane", () => {
  const ids = createIdFactory();
  const first = openSurface(createDefaultLayout(ids), {
    kind: "logs",
    title: "Editor Draft",
    regionAffinity: "right",
    placement: "tab",
  }, ids);
  const second = openSurface(first.state, {
    kind: "terminal",
    title: "Right Logs",
    regionAffinity: "right",
    placement: "tab",
  }, ids);
  const initialLayout = {
    ...second.state,
    activeRegionId: "right" as const,
    activeSurfaceId: first.surfaceId,
    regions: {
      ...second.state.regions,
      right: { ...second.state.regions.right, activeSurfaceId: first.surfaceId },
    },
  };
  let layout!: ReturnType<typeof useLayoutPort>;
  let mountCount = 0;
  function EditorStub({ title }: { title: string }) {
    useState(() => {
      if (title === "Editor Draft") mountCount += 1;
      return true;
    });
    return <input aria-label={title} defaultValue="" />;
  }
  function Host() {
    layout = useLayoutPort();
    useSurfaceFrameHotkeys(layout);
    return (
      <TiledLayout
        port={layout}
        renderSurface={(surface) => <EditorStub title={surface.title} />}
      />
    );
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={initialLayout}>
          <Host />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );

  const editorInput = screen.getByRole("textbox", { name: "Editor Draft" }) as HTMLInputElement;
  fireEvent.change(editorInput, { target: { value: "draft before Restore" } });
  expect(mountCount).toBe(1);

  // Expand editor, then hide the right rail (`closeRegion("right")`).
  act(() => {
    layout.maximizeSurface(first.surfaceId);
  });
  act(() => {
    layout.closeRegion("right");
  });
  expect(layout.state.regions.right.mode).toBe("closed");
  expect(layout.state.regions.right.tree).toBeNull();
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("draft before Restore");

  // Click the actual visible Restore button BEFORE reopening the right rail.
  const restoreBtn = screen.getByRole("button", { name: /restore/i });
  fireEvent.click(restoreBtn);
  expect(layout.state.maximized).toBeNull();
  expect(layout.state.regions.right.mode).toBe("open");
  expect(layout.state.regions.right.tree).not.toBeNull();
  expect(layout.state.regions.right.activeSurfaceId).toBe(first.surfaceId);
  expect(screen.getByRole("textbox", { name: "Editor Draft" })).toBe(editorInput);
  expect(editorInput.value).toBe("draft before Restore");
  expect(mountCount).toBe(1);

  // Re-expand, hide the right rail again, and verify Ctrl+W closes the visible expanded editor
  // (not the occluded main pane) even when focus sits outside the frame.
  act(() => {
    layout.maximizeSurface(first.surfaceId);
  });
  act(() => {
    layout.closeRegion("right");
  });
  expect(layout.state.regions.right.tree).toBeNull();
  fireEvent.keyDown(document.body, { key: "w", ctrlKey: true });
  expect(layout.state.maximized).toBeNull();
  expect(layout.state.surfaces[first.surfaceId]).toBeUndefined();
  expect(layout.state.surfaces[second.surfaceId]).toBeDefined();
});

it.each([
  ["Logs A", "Terminal B"],
  ["Terminal B", "Logs A"],
])("keeps the shortcut on %s's sibling %s after its More menu takes focus", async (clicked, keyboard) => {
  const panes = mountPanes("split");
  const body = screen.getByRole("textbox", { name: clicked });
  fireEvent.mouseDown(body);
  act(() => body.focus());
  const more = screen.getByRole("button", { name: `More for ${keyboard}` });
  act(() => more.focus());
  fireEvent.keyDown(more, { key: "Enter" });
  const menu = await screen.findByRole("menu");
  const item = within(menu).getAllByRole("menuitem")[0];
  act(() => item.focus());
  expect(item.closest("[data-surface-frame]")).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "w", ctrlKey: true });
  const clickedId = clicked === "Logs A" ? panes.logs : panes.terminal;
  const keyboardId = keyboard === "Logs A" ? panes.logs : panes.terminal;
  expect(panes.state.surfaces[clickedId]).toBeDefined();
  expect(panes.state.surfaces[keyboardId]).toBeUndefined();
});
