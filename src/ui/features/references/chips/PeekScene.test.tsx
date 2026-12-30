// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { PeekScene } from "./PeekScene";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensLayout;
});

it.each(["ticket", "decision"] as const)("draws lines and no landscape on the card of a %s in Deco", (kind) => {
  document.documentElement.dataset.lensLayout = "quiet";
  const { container } = render(<PeekScene kind={kind} />);
  expect(container.querySelector(".lens-peek-wave")).not.toBeNull();
  expect(container.querySelector(".pc-scene")).toBeNull();
});

it("keeps the landscape in the other themes", () => {
  document.documentElement.dataset.lensLayout = "classic";
  const { container } = render(<PeekScene kind="ticket" />);
  expect(container.querySelector(".lens-peek-scene")).not.toBeNull();
});
