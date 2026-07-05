// @vitest-environment jsdom
/**
 * TileFrame wiring — Detach opens a native window sized to the surface.
 * The Float affordance is GONE (Earl 2026-07-05: floats replaced by detached
 * windows that retain the surface's w x h).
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

describe("TileFrame wiring: Detach→window, no Float affordance", () => {
  it("Detach button is shown and calls onDetach; Float button no longer exists", () => {
    const onDetach = vi.fn();
    const surface = makeSurface({ title: "Chat" });

    const { getByLabelText, queryByLabelText } = render(
      <TileFrame
        surface={surface}
        active={false}
        regionId="main"
        onFocus={() => {}}
        onClose={() => {}}
        onDetach={onDetach}
      >
        <div />
      </TileFrame>,
    );

    const detachBtn = getByLabelText(/Detach Chat to a window/);
    fireEvent.click(detachBtn);
    expect(onDetach).toHaveBeenCalledOnce();

    // The Float affordance is dropped — detached windows replaced overlays.
    expect(queryByLabelText(/Float Chat/i)).toBeNull();
    // Old "Open in new window" affordance must also stay gone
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
    expect(queryByLabelText(/Float Notes/i)).toBeNull();
  });
});
