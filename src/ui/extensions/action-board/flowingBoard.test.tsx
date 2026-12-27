// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { FlowingBoard } from "./FlowingBoard";

const NOW = Date.now();
const ticket = (id: string, status: string): ActionItem => ({ ...EMPTY_DRAFT, id, ref: id, title: `Ticket ${id}`, status, egregoreProjectId: "p1", createdAt: NOW, updatedAt: NOW });
const tickets = [ticket("T-1", "backlog"), ticket("T-2", "todo"), ticket("T-3", "in_progress"), ticket("T-4", "in_review"), ticket("T-5", "blocked"), ticket("T-6", "done")];
const onMove = vi.fn(async () => {});
const board = (finished = false) => <FlowingBoard items={tickets} allItems={tickets} scope={null} finished={finished} projectNames={new Map()} selectedId={null} onOpen={vi.fn()} onMove={onMove} />;
const stage = (name: string) => screen.getByRole("region", { name });
const opened = () => [...document.querySelectorAll(".board-stage[data-open]")].map(part => part.getAttribute("aria-label"));
const data = () => { const kept = new Map<string, string>(); return { setData: (k: string, v: string) => kept.set(k, v), getData: (k: string) => kept.get(k) ?? "", effectAllowed: "", dropEffect: "" }; };

beforeEach(() => {
  onMove.mockClear();
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
  window.localStorage.clear();
});
afterEach(async () => { cleanup(); await act(async () => undefined); });

it("starts with work and review open, and keeps what the person opens and closes", () => {
  const first = render(board());
  expect(opened()).toEqual(["In progress", "In review"]);
  expect(screen.queryByRole("region", { name: "Done" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Backlog/ }));
  fireEvent.click(screen.getByRole("button", { name: /In progress/ }));
  fireEvent.click(screen.getByRole("button", { name: /In review/ }));
  expect(opened()).toEqual(["Backlog"]);
  expect((screen.getByRole("button", { name: /Backlog/ }) as HTMLButtonElement).disabled).toBe(true);
  first.unmount();
  render(board(true));
  expect(opened()).toEqual(["Backlog"]);
  expect(stage("Done")).toBeTruthy();
});

it("takes a card on a closed stage, and the stages that cannot take it step back while it is in hand", () => {
  render(board());
  fireEvent.click(screen.getByRole("button", { name: /Backlog/ }));
  const card = document.querySelector('[data-ticket="T-1"]')!, dataTransfer = data();
  fireEvent.dragStart(card, { dataTransfer });
  expect([...document.querySelectorAll(".board-stage[data-refuses]")].map(part => part.getAttribute("aria-label"))).toEqual(["In progress", "In review", "Blocked"]);
  fireEvent.drop(stage("In review"), { dataTransfer });
  expect(onMove).not.toHaveBeenCalled();
  fireEvent.dragOver(stage("To do"), { dataTransfer });
  fireEvent.drop(stage("To do"), { dataTransfer });
  expect(onMove).toHaveBeenCalledWith("T-1", "todo", expect.anything());
  expect(document.querySelector("[data-refuses]")).toBeNull();
});

it.each([["the board of everything", null], ["a project's board", "p1"]])("draws only the cards in view of a stage with hundreds, on %s", (_name, scope) => {
  const many = Array.from({ length: 400 }, (_, n) => ticket(`T-${n + 1}`, "in_progress"));
  const page = document.createElement("div");
  page.style.overflowY = "auto";
  document.body.append(page);
  // The page shows 600 of what stands in it, and everything in it is as tall as its cards.
  const tall = (element: Element) => Math.max(1, ...[element, ...element.querySelectorAll<HTMLElement>("*")].map(part => parseFloat((part as HTMLElement).style.blockSize) || 0));
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) { return this === page ? 600 : tall(this); });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return tall(this); });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this === page ? 600 : 122; });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return { top: 0, left: 0, right: 0, bottom: 122, width: 300, height: 122 } as DOMRect; });
  try {
    render(<FlowingBoard items={many} allItems={many} scope={scope} finished={false} projectNames={new Map()} selectedId={null} onOpen={vi.fn()} onMove={onMove} />, { container: page });
    const cards = document.querySelectorAll(".board-card").length;
    expect(cards).toBeGreaterThan(3);
    expect(cards).toBeLessThan(30);
  } finally {
    vi.restoreAllMocks();
    page.remove();
  }
});
