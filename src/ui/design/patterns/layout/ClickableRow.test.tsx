// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ClickableRow } from "./ClickableRow";
import { ListItemRow } from "./ListItemRow";

describe("ClickableRow", () => {
  it("presses on click, Enter, and Space", () => {
    const onPress = vi.fn();
    render(<ClickableRow onPress={onPress}>Open row</ClickableRow>);
    const row = screen.getByRole("button", { name: "Open row" });

    fireEvent.click(row);
    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " " });

    expect(onPress).toHaveBeenCalledTimes(3);
    expect(row.getAttribute("tabindex")).toBe("0");
  });

  it("does not press when disabled", () => {
    const onPress = vi.fn();
    render(
      <ClickableRow disabled onPress={onPress}>
        Disabled row
      </ClickableRow>,
    );
    const row = screen.getByRole("button", { name: "Disabled row" });

    fireEvent.click(row);
    fireEvent.keyDown(row, { key: "Enter" });

    expect(onPress).not.toHaveBeenCalled();
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.getAttribute("tabindex")).toBe("-1");
  });
});

describe("ListItemRow", () => {
  it("composes the icon/title/badge/subtitle/actions row skeleton", () => {
    const onPress = vi.fn();
    render(
      <ListItemRow
        onPress={onPress}
        className="row-shell"
        icon={<span data-testid="row-icon">I</span>}
        iconClassName="row-icon"
        contentClassName="row-content"
        title="Main title"
        titleClassName="row-title"
        titleRowClassName="row-title-line"
        badge="Active"
        badgeClassName="row-badge"
        subtitle="Secondary text"
        subtitleClassName="row-subtitle"
        actionsClassName="row-actions"
        actions={<button type="button">Action</button>}
      />,
    );

    const row = screen.getByRole("button", { name: /main title/i });
    expect(row.className).toContain("row-shell");
    expect(screen.getByTestId("row-icon").parentElement?.className).toContain(
      "row-icon",
    );
    expect(screen.getByText("Main title").className).toContain("row-title");
    expect(screen.getByText("Active").className).toContain("row-badge");
    expect(screen.getByText("Secondary text").className).toContain(
      "row-subtitle",
    );
    expect(screen.getByRole("button", { name: "Action" }).parentElement?.className)
      .toContain("row-actions");

    fireEvent.keyDown(row, { key: "Enter" });
    expect(onPress).toHaveBeenCalledOnce();
  });
});
