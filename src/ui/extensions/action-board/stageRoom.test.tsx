// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { builtInColumns } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { FlowingBoard } from "./FlowingBoard";
import { firstCards, openStages, StageRoom, stagesThatFit } from "./stageRoom";

const wish = (status: string, more = {}) => ({ status, held: false, needs: 0, tickets: 1, ...more });

it("counts the open stages that fit beside the closed ones, and never less than one", () => {
  expect(stagesThatFit(1300, 11, 220, 58, 8, 40)).toBe(3);
  expect(stagesThatFit(1300, 4, 220, 58, 8, 40)).toBe(6);
  expect(stagesThatFit(300, 11, 220, 58, 8, 40)).toBe(1);
  // The closed ones lie elsewhere: then only the open ones share the width.
  expect(stagesThatFit(1300, 11, 288, 0, 22, 40)).toBe(4);
});

it("shows the first cards of a stage, and always those that need the person", () => {
  const cards = ["a", "b", "c", "d", "needs", "f"], needs = (card: string) => card === "needs";
  expect(firstCards(cards, 3, needs)).toEqual(["a", "b", "needs"]);
  expect(firstCards(cards, 3, () => true)).toEqual(cards);
  expect(firstCards(cards, 0, needs)).toBe(cards);
});

it("keeps what is worked in, then what was opened last, then what needs the person, and an empty stage last", () => {
  const all = [wish("empty", { tickets: 0 }), wish("full"), wish("asks", { needs: 2 }), wish("late"), wish("held", { held: true, tickets: 0 })];
  expect([1, 2, 3, 4].map((fit) => [...openStages(all, fit, ["late"])].at(-1))).toEqual(["held", "late", "asks", "full"]);
});

let wide = 0;
beforeEach(() => {
  window.localStorage.clear();
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => wide);
  installLensRuntime(createTestRuntime({ projects: {}, actionItems: { listColumns: async (scope: string) => builtInColumns(scope) } } as never));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const item = (id: string, status: string) => ({ ...EMPTY_DRAFT, id, ref: id.toUpperCase(), title: id, status, egregoreProjectId: "p", createdAt: 1, updatedAt: 1 }) as ActionItem;
const items = Array.from({ length: 900 }, (_, i) => item(`t${i}`, ["backlog", "todo", "in_progress", "in_review", "blocked"][i % 5]!));
const board = async (open: number, closed = 3.625, tickets = items) => {
  render(<StageRoom.Provider value={{ open, closed, cards: 0 }}><div><FlowingBoard items={tickets} allItems={tickets} scope="p" finished projectNames={new Map()} selectedId={null} onOpen={vi.fn()} onMove={vi.fn()} /></div></StageRoom.Provider>);
  await act(async () => undefined);
};
const open = () => [...document.querySelectorAll<HTMLElement>(".board-stage[data-open]")].map((stage) => stage.dataset.stage);

it("closes the open stages that have no room, and gives the room to the one that is opened", async () => {
  wide = 640;
  await board(13.75);
  expect(open()).toEqual(["in_progress"]);
  fireEvent.click(screen.getByRole("button", { name: /In review/i, expanded: false }));
  expect(open()).toEqual(["in_review"]);
  fireEvent.click(screen.getByRole("button", { name: /Blocked/i, expanded: false }));
  expect(open()).toEqual(["blocked"]);
});

it("leaves every stage as the person has it when no room is asked for", async () => {
  wide = 640;
  await board(0);
  expect(open()).toEqual(["in_progress", "in_review"]);
});

it("keeps an unsent review note when opening another stage folds the review stage", async () => {
  wide = 640;
  await board(13.75, undefined, [{ ...item("boat", "in_review"), activeReview: { roundRef: "r", round: 1, reviewerId: "operator" } },
    item("sail", "blocked"), item("mast", "in_progress")]);
  const review = () => screen.getByRole("button", { name: /In review/i });
  if (review().getAttribute("aria-expanded") === "false") fireEvent.click(review());
  fireEvent.click(screen.getByRole("button", { name: /Not yet, send boat back/i }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Check the keel" } });
  fireEvent.click(screen.getByRole("button", { name: /Blocked/i, expanded: false }));
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(review());
  expect(screen.getByDisplayValue("Check the keel")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: /Not yet, send boat back/i }));
  expect(screen.queryByDisplayValue("Check the keel")).toBeNull();
});
