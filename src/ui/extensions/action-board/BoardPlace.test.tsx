// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { loadThemeViews } from "@/ui/theme-views/themeViews";
import asLensDrawsIt from "@/ui/theme-views/as-lens-draws-it/board.tsx?raw";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { EMPTY_LIST_FILTER } from "./actionBoardListModel";
import { BoardPlace, type BoardParts } from "./BoardPlace";

const item = (id: string, title: string, status: string) => ({ ...EMPTY_DRAFT, id, ref: id.toUpperCase(), title, status, createdAt: 1, updatedAt: 1 }) as ActionItem;
const items = [item("a", "Paint the boat", "todo"), item("b", "Mend the sail", "in_progress"), item("c", "Clean the deck", "done")];
const parts: BoardParts = { Toolbar: <nav>Bar</nav>, Tracks: null, Tickets: <ul><li>All of it</li></ul>, NewTicket: <form /> };
const open = vi.fn(), create = vi.fn(), move = vi.fn(async () => {});
const shown = { scroll: "lens-board-scroll", items, scope: "", filter: EMPTY_LIST_FILTER, stage: "all" as const, project: null, projectNames: new Map<string, string>(), open, move, create };
const wear = (source: string) => act(() => loadThemeViews({
  list: async () => ({ themes: [{ id: "harbour", name: "Harbour", allowed: true, views: { board: "board.tsx" } }], snippets: [], root: "" }),
  readThemeView: async () => source,
}, "harbour"));
const board = () => render(<BoardPlace shown={shown} parts={parts}><div className="lens-board-scroll">{parts.Toolbar}{parts.Tracks}{parts.Tickets}</div>{parts.NewTicket}</BoardPlace>);

afterEach(async () => { cleanup(); vi.clearAllMocks(); await act(() => loadThemeViews({ list: vi.fn(), readThemeView: vi.fn() }, null)); });

it("draws the board from a file exactly as Lens draws it", async () => {
  const { container } = board();
  const byLens = container.innerHTML;
  await wear(asLensDrawsIt);
  expect(container.innerHTML.replace(/\n/g, "")).toBe(byLens);
});

it("hands a view the tickets and stages, and moves, opens and makes tickets for it", async () => {
  await wear(`import { Button, Row, Stage, Title } from "lens"
export default function Board({ tickets, stages, move, open, create }) {
  return <>
    <Title>{tickets.length} tickets</Title>
    {tickets.map((ticket) => <Row key={ticket.id} onPress={() => move(ticket, "next")}><b>{ticket.title}</b> <Stage of={ticket} /></Row>)}
    <Button onPress={() => open(stages.find((stage) => stage.tickets.length).tickets[0])}>Open the first</Button>
    <Button onPress={create}>New</Button>
  </>
}`);
  board();
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("3 tickets");
  const row = screen.getByRole("button", { name: /Paint the boat/ });
  expect(row.textContent).toMatch(/^Paint the boat .+/);
  fireEvent.click(row);
  expect(move).toHaveBeenCalledWith("a", "in_progress", expect.objectContaining({ target: "in_progress" }));
  fireEvent.click(screen.getByRole("button", { name: "Open the first" }));
  expect(open).toHaveBeenCalledWith("a");
  fireEvent.click(screen.getByRole("button", { name: "New" }));
  expect(create).toHaveBeenCalledOnce();
});

it("tells a view beforehand what may be moved by hand", async () => {
  await wear('export default (props) => props.tickets.map((ticket) => <i key={ticket.id}>{ticket.title}: {["next", "back", "backlog", "done"].filter((to) => props.canMove(ticket, to)).join()}</i>)');
  board();
  expect([...document.querySelectorAll("i")].map((line) => line.textContent)).toEqual(["Paint the boat: back,backlog", "Mend the sail: ", "Clean the deck: "]);
});

it("shows why Lens refused a move", async () => {
  move.mockRejectedValueOnce(new Error("The board is not reachable."));
  await wear('import { Button } from "lens"\nexport default ({ move }) => <Button onPress={() => move({ id: "a" }, "next")}>On</Button>');
  board();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "On" })); });
  expect(screen.getByRole("alert").textContent).toBeTruthy();
});

/** The themes that arrange this page themselves. */
const DRAWN = ["obsidian-starlight", "paper"];

it.each(DRAWN)("stands under its name in a theme that draws it, with every part of Lens (%s)", async (theme) => {
  await wearShipped(theme);
  board();
  expect(screen.getByRole("heading", { level: 1, name: "Board" })).toBeTruthy();
  expect(screen.getByRole("navigation").textContent).toBe("Bar");
  expect(screen.getByText("All of it").closest(".lens-board-scroll")).not.toBeNull();
  expect(document.querySelector("form")).not.toBeNull();
});
