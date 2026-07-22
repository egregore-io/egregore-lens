// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TabStrip } from "./TabStrip";

afterEach(() => cleanup());

describe("TabStrip", () => {
  it("owns the complete visual tab shell and its trailing action", () => {
    render(
      <TabStrip
        activeId="a"
        ariaLabel="Documents"
        items={[
          {
            action: (
              <button aria-label="Close A" type="button">
                ×
              </button>
            ),
            id: "a",
            label: "A",
          },
        ]}
        onSelect={vi.fn()}
        trailingAction={
          <button aria-label="Add document" type="button">
            +
          </button>
        }
      />,
    );

    const strip = screen.getByRole("tablist", { name: "Documents" });
    const close = screen.getByRole("button", { name: "Close A" });
    expect(close.parentElement?.getAttribute("data-active")).toBe("true");
    expect(strip.lastElementChild).toBe(
      screen.getByRole("button", { name: "Add document" }),
    );
  });
});
