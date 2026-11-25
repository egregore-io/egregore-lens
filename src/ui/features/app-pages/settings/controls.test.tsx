// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToggleRow } from "./controls";

afterEach(() => cleanup());

describe("ToggleRow", () => {
  it("its switch is named by the row's label in the accessibility tree", () => {
    const onChange = vi.fn();
    render(<ToggleRow label="Sample setting" hint="What it does" checked={false} onChange={onChange} />);
    const toggle = screen.getByRole("switch", { name: "Sample setting" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("two rows have two distinctly named switches; a disabled one says so", () => {
    render(
      <>
        <ToggleRow label="First" checked onChange={() => {}} />
        <ToggleRow label="Second" checked={false} disabled onChange={() => {}} />
      </>,
    );
    expect(screen.getByRole("switch", { name: "First" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("switch", { name: "Second" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
