// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DialogFrame } from "@/ui/design/patterns";

afterEach(cleanup);

it.each([undefined, "sheet"] as const)(
  "shares dialog chrome and backdrop handling for %s placement",
  (placement) => {
    const close = vi.fn();
    const { getByRole } = render(
      <DialogFrame
        placement={placement}
        title="Choose a ticket"
        onClose={close}
        closeOnOverlayMouseDown
        footer={<button type="button">Keep</button>}
      >
        <button type="button">Edit</button>
      </DialogFrame>,
    );
    const panel = getByRole("dialog", { name: "Choose a ticket" });
    expect(panel.classList.contains("lens-dialog-frame")).toBe(true);
    expect(panel.dataset.placement).toBe(placement ?? "center");
    fireEvent.mouseDown(getByRole("button", { name: "Edit" }));
    expect(close).not.toHaveBeenCalled();
    fireEvent.mouseDown(panel.parentElement!);
    expect(close).toHaveBeenCalledOnce();
    expect(getByRole("button", { name: "Keep" })).toBeTruthy();
  },
);

it("binds frame elevation to the theme's popover shadow", () => {
  const css = readFileSync(
    "src/ui/design/patterns/frames/dialogFrame.css",
    "utf8",
  );
  expect(css.match(/box-shadow\s*:\s*([^;]+);/g)).toEqual([
    "box-shadow: var(--lens-shadow-popover);",
  ]);
});
