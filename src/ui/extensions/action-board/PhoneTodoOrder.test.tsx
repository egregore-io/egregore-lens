// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TickTickActionList } from "./ActionBoardViews";
import { EMPTY_DRAFT } from "./actionBoardModel";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensMobile;
  vi.unstubAllGlobals();
});

it("keeps To do rank in phone Board while List sorts independently", () => {
  document.documentElement.dataset.lensMobile = "true";
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const items = ["Beta", "Alpha"].map((title, sortOrder) => ({
    ...EMPTY_DRAFT, id:title, title, createdAt:1, updatedAt:sortOrder+1,
    status:"todo", egregoreProjectId:"p", sortOrder,
  }));
  const props = { items, selectedId:null, onMove:vi.fn(), onSelect:vi.fn() };
  const order = () => Array.from(document.querySelectorAll(".lens-board-triage-title"), el => el.textContent);
  const view = render(<TickTickActionList {...props} singleStatus/>);
  expect(order()).toEqual(["Beta","Alpha"]);
  view.rerender(<TickTickActionList {...props} sort="title"/>);
  expect(order()).toEqual(["Alpha","Beta"]);
});
