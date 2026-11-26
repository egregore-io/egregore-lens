// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SurfaceFrameRow } from "../SurfaceFrameRow";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("previews details by hover while typing focus stays in the pane, including on dismissal", () => {
  vi.useFakeTimers();
  render(<>
    <input aria-label="Draft" />
    <SurfaceFrameRow surfaceId="agent" placement="split" title="Agent"
      decl={{ identity: { card: <div>Agent session</div> } }}
      actions={[]} menuActions={[]} />
  </>);
  const input = screen.getByRole("textbox");
  input.focus();
  fireEvent.pointerEnter(screen.getByRole("button", { name: "Agent: details" }));
  act(() => { vi.advanceTimersByTime(500); });
  expect(screen.getByRole("dialog").textContent).toBe("Agent session");
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: "Escape" });
  act(() => { vi.runOnlyPendingTimers(); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(input);
});
