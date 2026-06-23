// @vitest-environment jsdom
/**
 * Task 6 TDD: TileFrame wiring — Detach opens a window, Float keeps overlay.
 * Uses jsdom + @testing-library/react for click interaction.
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
  it("Detach button is shown and calls onDetach; Float button calls onFloat; no Open-in-new-window button", () => {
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

    // Detach button must exist and call onDetach
    const detachBtn = getByLabelText(/Detach Chat to a window/);
    fireEvent.click(detachBtn);
    expect(onDetach).toHaveBeenCalledOnce();

    // Float button must exist and call onFloat
    const floatBtn = getByLabelText(/Float Chat/);
    fireEvent.click(floatBtn);
    expect(onFloat).toHaveBeenCalledOnce();

    // Old "Open in new window" affordance must be gone
    expect(queryByLabelText(/Open .* in new window/i)).toBeNull();
  });

  it("Detach button is absent when onDetach is not provided", () => {
    const onFloat = vi.fn();
    const surface = makeSurface({ title: "Notes" });

    const { queryByLabelText } = render(
      <TileFrame
        surface={surface}
        active={false}
        regionId="main"
        onFocus={() => {}}
        onClose={() => {}}
        onFloat={onFloat}
      >
        <div />
      </TileFrame>,
    );

    expect(queryByLabelText(/Detach Notes to a window/i)).toBeNull();
    // Float is still present
    expect(queryByLabelText(/Float Notes/i)).not.toBeNull();
  });
});
