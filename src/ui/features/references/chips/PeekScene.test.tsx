// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { PeekScene } from "./PeekScene";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensTheme;
});

it.each(["ticket", "decision"] as const)("draws lines and no landscape on the card of a %s", (kind) => {
  const { container } = render(<PeekScene kind={kind} />);
  expect(container.querySelector(".lens-peek-wave")).not.toBeNull();
  expect(container.querySelector(".pc-scene")).toBeNull();
});

it("has a landscape under Starlight, and where a project wears its pictures", () => {
  document.documentElement.dataset.lensTheme = "obsidian-starlight";
  const { container } = render(<><PeekScene kind="ticket" /><ThemeScope value={{ "data-pc-design": "deco" }}><PeekScene kind="ticket" /></ThemeScope></>);
  expect(container.querySelectorAll(".lens-peek-scene")).toHaveLength(1);
  expect(container.querySelectorAll(".lens-peek-wave")).toHaveLength(1);
});
