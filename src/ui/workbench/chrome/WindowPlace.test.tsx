// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { getLeftRail } from "@/ui/features/left-rail/leftRailPreferences";
import { useEveryTab } from "@/ui/workbench/layout/everyTab";
import { useWindowMark, WindowPlace } from "./WindowPlace";

afterEach(async () => { cleanup(); await wearShipped(null); });

it("lies behind what stands in the window, which stays where it is when a theme comes and goes", async () => {
  const began = vi.fn();
  const Pane = () => { useEffect(began, []); return <main />; };
  const { container } = render(<div><WindowPlace popout={false} /><Pane /></div>);
  expect(container.innerHTML).toBe("<div><main></main></div>");
  const pane = container.querySelector("main");
  await wearShipped("obsidian-starlight");
  expect(container.querySelector(".sl-window")?.nextElementSibling).toBe(pane);
  await wearShipped(null);
  expect(container.querySelector(".sl-window")).toBeNull();
  expect(began).toHaveBeenCalledOnce();
});

it("names the theme that draws the window on the shell and for what stands outside of it", async () => {
  const Shell = () => <div data-testid="shell" {...useWindowMark()}><WindowPlace popout={false} /></div>;
  const { getByTestId } = render(<Shell />);
  const marks = () => [getByTestId("shell"), document.documentElement].map((element) => element.getAttribute("data-window-by-theme"));
  expect(marks()).toEqual([null, null]);
  for (const theme of ["obsidian-starlight", "paper"]) {
    await wearShipped(theme);
    expect(marks()).toEqual([theme, theme]);
  }
  await wearShipped(null);
  expect(marks()).toEqual([null, null]);
});

it("shows in Paper also a tab that is alone, and takes the names from the dividers when the person wants", async () => {
  const Tabs = () => <output>{useEveryTab() ? "every tab" : "as Lens does"}</output>;
  render(<><WindowPlace popout={false} /><Tabs /></>);
  expect(screen.getByRole("status").textContent).toBe("as Lens does");
  await wearShipped("paper");
  expect(screen.getByRole("status").textContent).toBe("every tab");
  // jsdom does not read the nested rule that shows the key, only the one that hides it on the phone.
  fireEvent.click(screen.getByTitle("Show only the signs of the dividers"));
  expect(getLeftRail().signsOnly).toBe(true);
  expect(screen.getByTitle("Show the names of the dividers").getAttribute("aria-pressed")).toBe("true");
  await wearShipped(null);
  expect(screen.getByRole("status").textContent).toBe("as Lens does");
});
