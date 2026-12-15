// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChapterFooter, ChapterIndex, DocumentContents } from "./DocumentContents";
import { pageChapters } from "./pageFormat/chapters";
import { parsePage } from "./pageFormat/parse";

afterEach(cleanup);

const source = ["## 1. Overview", "Intro. ".repeat(600), "## 2. Stories",
  "Read on.", "### Authoring", "Steps", "### Sharing", "Tests", "## 3. Links"].join("\n");
const { entries } = pageChapters([...parsePage(source).page.nodes]);

it("searches collapsed branches by heading and jumps to the nested source", () => {
  const onSelect = vi.fn();
  render(<DocumentContents entries={entries} selected={entries[0]} onSelect={onSelect} />);
  expect(screen.queryByRole("button", { name: "Authoring" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Find a heading" }));
  const modal = screen.getByRole("dialog", { name: "Contents" });
  const field = within(modal).getByRole("searchbox");
  fireEvent.change(field, {target: {value: "nothing"}});
  expect(within(modal).getByText("No matching heading")).toBeTruthy();
  fireEvent.change(field, {target: {value: "AUTH"}});
  fireEvent.click(within(modal).getByRole("button", { name: "Authoring" }));
  expect(onSelect).toHaveBeenCalledWith(entries[2]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("expands independently, supports the chapter index and reaches the next sibling", () => {
  const onSelect = vi.fn();
  const props = {entries, selected: entries[1], onSelect};
  render(<><DocumentContents {...props} /><ChapterIndex {...props} /><ChapterFooter {...props} selected={entries[2]} /></>);
  const rail = within(screen.getByRole("navigation", { name: "Table of Contents" }));
  const branch = rail.getByRole("button", { name: "Stories subsections" });
  expect(branch.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(branch);
  expect(branch.getAttribute("aria-expanded")).toBe("false");
  const index = screen.getByRole("navigation", { name: "Stories chapters" });
  const toggle = within(index).getByRole("button", { name: "Authoring" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)?.textContent).toContain("Steps");
  fireEvent.click(toggle);
  expect(within(index).queryByRole("button", { name: /Read section/ })).toBeNull();
  fireEvent.click(toggle);
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.click(within(index).getByRole("button", { name: "Read section Authoring" }));
  expect(onSelect).toHaveBeenLastCalledWith(entries[2]);
  fireEvent.click(screen.getByRole("button", { name: "Next Sharing" }));
  expect(onSelect).toHaveBeenLastCalledWith(entries[3]);
});
