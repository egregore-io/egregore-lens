// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { wearShipped } from "@/ui/theme-views/wearForTests";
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

it("marks the shell as long as a theme draws the window", async () => {
  const Shell = () => <div data-testid="shell" {...useWindowMark()}><WindowPlace popout={false} /></div>;
  const { getByTestId } = render(<Shell />);
  expect(getByTestId("shell").hasAttribute("data-window-by-theme")).toBe(false);
  await wearShipped("obsidian-starlight");
  expect(getByTestId("shell").hasAttribute("data-window-by-theme")).toBe(true);
});
