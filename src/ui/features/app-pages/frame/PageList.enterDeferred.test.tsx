// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PageList } from "./PageList";

describe("PageList immediate Enter", () => {
  it("resolves current hits synchronously so immediate Enter opens the new query result", () => {
    const openAlpha = vi.fn();
    const openBeta = vi.fn();
    const search = (q: string) => {
      if (q.toLowerCase().includes("beta")) {
        return [{ key: "beta", label: "Beta setting", icon: null, onOpen: openBeta }];
      }
      return [{ key: "alpha", label: "Alpha setting", icon: null, onOpen: openAlpha }];
    };

    render(
      <PageList
        title="Settings"
        find="Find a setting"
        groups={[]}
        search={search}
      />,
    );
    const input = screen.getByRole("combobox", { name: "Find a setting" });
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(openBeta).toHaveBeenCalledTimes(1);
    expect(openAlpha).not.toHaveBeenCalled();
  });
});
