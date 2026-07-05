// @vitest-environment jsdom
/**
 * TileFrame wiring — Detach opens a native window sized to the surface;
 * Float keeps the in-window overlay (Owner 2026-07-05: both coexist — detach
 * retains the surface's w x h, float stays for quick in-window cases).
 */

import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { TileFrame } from "../TileFrame";

function makeSurface(overrides: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: "s1",
    kind: "chat",
    title: "Chat",
    closePolicy: "close",
    regionAffinity: "main",
    ...overrides,
  } as SurfaceInstance;
}

describe("TileFrame wiring: Detach→window, Float→overlay", () => {
  it("Detach and Float buttons are both shown and call their handlers", () => {
    const onDetach = vi.fn();
    const onFloat = vi.fn();
    const surface = makeSurface({ title: "Chat" });

    const { getByLabelText, queryByLabelText } = render(
      <TileFrame
        surface={surface}
        active={false}
        regionId="main"
        onFocus={() => {}}
        onClose={() => {}}
        onDetach={onDetach}
        onFloat={onFloat}
      >
        <div />
      </TileFrame>,
    );

    const detachBtn = getByLabelText(/Detach Chat to a window/);
    fireEvent.click(detachBtn);
    expect(onDetach).toHaveBeenCalledOnce();

    fireEvent.click(getByLabelText(/Float Chat/));
    expect(onFloat).toHaveBeenCalledOnce();

    // Old "Open in new window" affordance must stay gone
    expect(queryByLabelText(/Open .* in new window/i)).toBeNull();
  });

  it("Detach button is absent when onDetach is not provided", () => {
    const surface = makeSurface({ title: "Notes" });

    const { queryByLabelText } = render(
      <TileFrame
        surface={surface}
        active={false}
        regionId="main"
        onFocus={() => {}}
        onClose={() => {}}
      >
        <div />
      </TileFrame>,
    );

    expect(queryByLabelText(/Detach Notes to a window/i)).toBeNull();
  });
});
