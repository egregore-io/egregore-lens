// @vitest-environment jsdom
/** Where panes do not split, no button, menu row or key offers it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { LayoutPort } from "@/ports";
import { createDefaultLayout, createIdFactory, floatSurface, openSurface } from "@/ui/workbench/protocol";
import { PreviewPlacementMenu } from "@/ui/features/explorer/PreviewPlacementMenu";
import { surfaceFrameActions, surfaceFrameMenuActions } from "../surfaceFrameActions";
import { surfaceFramePolicyFor } from "../surfaceFrameLayout";
import { frameActionForKey, useSurfaceFrameHotkeys } from "../useSurfaceFrameHotkeys";
import type { SurfacePlacement } from "../surfaceHeader";

vi.mock("@/lib/buildFeatures", () => ({ egregoreChatEnabled: true, paneSplittingEnabled: false }));
afterEach(cleanup);

const SPLITTING = ["split-right", "split-down", "dock-left"];

function port() {
  const ids = createIdFactory();
  const state = openSurface(
    createDefaultLayout(ids),
    { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
    ids,
  ).state;
  return { state, ids, splitSurface: vi.fn(), pairSurface: vi.fn(), maximizeSurface: vi.fn() } as unknown as LayoutPort;
}

describe("the frame's actions", () => {
  it.each(["main", "split", "rail", "overlay"] as SurfacePlacement[])("%s offers no split, in the row or the menu", (placement) => {
    const handlers = Object.fromEntries(SPLITTING.map((id) => [id, vi.fn()]));
    const input = { placement, title: "A", handlers: { ...handlers, close: vi.fn(), "dock-right": vi.fn() } };
    const ids = [...surfaceFrameActions(input), ...surfaceFrameMenuActions(input)].map((action) => action.id);
    expect(ids).toContain("close");
    expect(ids.filter((id) => SPLITTING.includes(id))).toEqual([]);
    const offered = surfaceFrameMenuActions(input, true).map((action) => action.id);
    expect(offered.some((id) => SPLITTING.includes(id))).toBe(true);
  });

  it("the layout gives no handler for them", () => {
    const layout = port();
    const surface = layout.state.surfaces[layout.state.activeSurfaceId]!;
    const docked = surfaceFramePolicyFor({ port: layout, surface, placement: "rail", decl: null });
    const floating = { ...layout, state: floatSurface(layout.state, surface.id, createIdFactory(50)) } as LayoutPort;
    const floated = surfaceFramePolicyFor({ port: floating, surface, placement: "overlay", decl: null });
    expect(floated.handlers["dock-right"]).toBeDefined();
    for (const id of SPLITTING) {
      expect(docked.handlers).not.toHaveProperty(id);
      expect(floated.handlers).not.toHaveProperty(id);
    }
  });
});

describe("the keys", () => {
  const backslash = { key: "\\", code: "Backslash", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };

  it("mean nothing to the frame", () => {
    expect(frameActionForKey(backslash, false)).toBeNull();
    expect(frameActionForKey({ ...backslash, shiftKey: true }, false)).toBeNull();
    expect(frameActionForKey(backslash, false, true)).toBe("split-right");
  });

  it("do nothing and are left to the page", () => {
    const layout = port();
    function Keys() {
      useSurfaceFrameHotkeys(layout);
      return null;
    }
    render(<Keys />);
    // fireEvent returns false when a handler took the key.
    expect(fireEvent.keyDown(window, backslash)).toBe(true);
    expect(fireEvent.keyDown(window, { ...backslash, shiftKey: true })).toBe(true);
    expect(layout.splitSurface).not.toHaveBeenCalled();
    expect(layout.pairSurface).not.toHaveBeenCalled();
  });
});

it("the preview placement menu has no place left of the chat", () => {
  const view = render(
    <PreviewPlacementMenu mode="right" activeChatSide="left" resolvedSide="right" onSelect={vi.fn()} />,
  );
  fireEvent.click(view.getByRole("button"));
  expect(document.querySelector('[data-placement-option="center"]')).not.toBeNull();
  expect(document.querySelector('[data-placement-option="left"]')).toBeNull();
});
