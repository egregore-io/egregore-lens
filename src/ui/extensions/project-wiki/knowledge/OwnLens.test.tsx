// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnLens } from "./OwnLens";
import { themePages } from "./themePages";

// The test page knows no colours, so the files are shown without them.
beforeEach(() => { vi.stubGlobal("CSS", { supports: () => false }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("does the same in every version, however it looks", () => {
  render(<OwnLens />);
  const show = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  show("The whole app");
  fireEvent.click(screen.getByRole("button", { name: "Paint the boat, To do" }));
  show("A layout");
  fireEvent.keyDown(screen.getByRole("button", { name: "Paint the boat, At work" }), { key: "Enter" });
  show("Tokens only");
  const done = screen.getByText("Done").parentElement!;
  expect(within(done).getAllByRole("button").map((ticket) => ticket.textContent)).toEqual(["Paint the boat", "Clean the deck"]);
});

it("leads from the guide of today to the places a theme can draw itself", () => {
  const opened: string[] = [];
  const pages = themePages((page) => opened.push(page));
  const limits = pages.find((page) => page.id === "single-parts")!.parts.find((part) => part.id === "snippets")!;
  render(<>{limits.body}</>);
  fireEvent.click(screen.getByRole("button", { name: "Make Lens your own" }));
  expect(opened).toEqual(["make-lens-your-own"]);
  expect(pages.map((page) => page.id)).toEqual(expect.arrayContaining(["make-lens-your-own", "every-place"]));
});
