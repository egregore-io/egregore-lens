// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readSearchEngine } from "@/ui/features/browser/searchEngine";
import { rememberSite } from "@/ui/features/browser/sitePlaces";
import { BrowserPage } from "./BrowserPage";

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

it("changes where words are searched", () => {
  render(<BrowserPage />);
  const engine = screen.getByRole<HTMLSelectElement>("combobox");
  expect([...engine.options].map(({ text }) => text)).toEqual(["DuckDuckGo", "Brave Search"]);
  expect(engine.value).toBe("duckduckgo");
  fireEvent.change(engine, { target: { value: "brave" } });
  expect(readSearchEngine()).toBe("brave");
});

it("clears the visited sites", () => {
  rememberSite("https://harbour.example/", "Harbour");
  render(<BrowserPage />);
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Nothing kept" }).disabled).toBe(true);
  expect(window.localStorage.getItem("lens.browser.places")).not.toContain("harbour");
});
