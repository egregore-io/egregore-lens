// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TableView } from "./TableView";
import { useDelimitedTable } from "./useDelimitedTable";

const CREW = 'name,role,since\nAda,captain,2019\n"Ben, junior",cook,2021\nCy,,9\n';
let height = 400;
beforeEach(() => {
  height = 400;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => height);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const typed = vi.fn();
type Extra = Partial<Parameters<typeof TableView>[0]>;
function File({ start = CREW, editable = false, ...extra }: { start?: string; editable?: boolean } & Extra) {
  const [text, setText] = useState(start);
  const { table, change } = useDelimitedTable(text, "/repo/crew.csv");
  return (
    <>
      <output>{text}</output>
      {table ? <TableView name="crew.csv" table={table} {...extra}
        onChange={editable ? (next) => { const written = change(next); typed(written); setText(written); } : undefined} /> : <p>No table</p>}
    </>
  );
}
const rows = () => within(screen.getByRole("table", { name: "crew.csv" })).getAllByRole("row").slice(1);
const column = (at: number) => rows().map((row) => {
  const cell = within(row).getAllByRole("cell")[at]!;
  return cell.querySelector("textarea")?.value ?? cell.textContent;
});
const field = (name: string) => screen.getByRole<HTMLTextAreaElement>("textbox", { name });
const text = () => screen.getByRole("status").textContent!;
beforeEach(() => typed.mockReset());

it("sorts by a column up, down and back, and leaves the file as it is", () => {
  render(<File />);
  const since = () => screen.getByRole("columnheader", { name: /since/ });
  expect(column(1)).toEqual(["Ada", "Ben, junior", "Cy"]);
  fireEvent.click(within(since()).getByRole("button"));
  expect([since().getAttribute("aria-sort"), column(1)]).toEqual(["ascending", ["Cy", "Ada", "Ben, junior"]]);
  fireEvent.click(within(since()).getByRole("button"));
  expect([since().getAttribute("aria-sort"), column(1)]).toEqual(["descending", ["Ben, junior", "Ada", "Cy"]]);
  fireEvent.click(within(since()).getByRole("button"));
  expect([since().getAttribute("aria-sort"), column(1)]).toEqual([null, ["Ada", "Ben, junior", "Cy"]]);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(text()).toBe(CREW);
});

it("writes a field where it stands in the file, also when sorted, and the rows keep their places while typing", () => {
  render(<File editable />);
  fireEvent.click(within(screen.getByRole("columnheader", { name: /since/ })).getByRole("button"));
  fireEvent.change(field("since, row 3"), { target: { value: "3000" } });
  expect(text()).toBe('name,role,since\nAda,captain,2019\n"Ben, junior",cook,2021\nCy,,3000\n');
  expect(column(1)).toEqual(["Cy", "Ada", "Ben, junior"]);
  fireEvent.change(field("role, row 3"), { target: { value: 'mate, "acting"' } });
  expect(text()).toBe('name,role,since\nAda,captain,2019\n"Ben, junior",cook,2021\nCy,"mate, ""acting""",3000\n');
  fireEvent.change(field("Name of column 2"), { target: { value: "post" } });
  expect(text().split("\n")[0]).toBe("name,post,since");
});

it("walks with Enter and Escape puts a field back", () => {
  render(<File editable />);
  field("role, row 1").focus();
  fireEvent.keyDown(document.activeElement!, { key: "Enter" });
  expect(document.activeElement).toBe(field("role, row 2"));
  fireEvent.keyDown(document.activeElement!, { key: "Enter", shiftKey: true });
  expect(document.activeElement).toBe(field("role, row 1"));
  fireEvent.change(document.activeElement!, { target: { value: "x" } });
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(text()).toBe(CREW);
  fireEvent.keyDown(document.activeElement!, { key: "Enter", altKey: true });
  expect(field("role, row 1").value).toContain("\n");
});

it("leaves composing Enter and Escape keys to the input method", () => {
  render(<File editable />);
  const cell = field("role, row 1");
  cell.focus();
  fireEvent.change(cell, { target: { value: "draft" } });
  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    fireEvent.keyDown(cell, { key: "Enter", ...composing });
    expect(document.activeElement).toBe(cell);
    fireEvent.keyDown(cell, { key: "Escape", ...composing });
    expect(cell.value).toBe("draft");
  }
});

it("takes back one field at a time, and gives it again", () => {
  let handle: { undo(): void; canUndo(): boolean } | null = null;
  render(<File editable onUndoReady={(next) => { handle = next; }} />);
  expect(handle!.canUndo()).toBe(false);
  for (const value of ["c", "ca", "cap"]) fireEvent.change(field("role, row 2"), { target: { value } });
  fireEvent.change(field("role, row 1"), { target: { value: "chief" } });
  const after = text();
  fireEvent.keyDown(field("role, row 1"), { key: "z", ctrlKey: true });
  expect(column(2)).toEqual(["captain", "cap", ""]);
  fireEvent.keyDown(field("role, row 1"), { key: "z", ctrlKey: true });
  expect(text()).toBe(CREW);
  fireEvent.keyDown(field("role, row 1"), { key: "y", ctrlKey: true });
  fireEvent.keyDown(field("role, row 1"), { key: "Z", ctrlKey: true, shiftKey: true });
  expect(text()).toBe(after);
});

it("draws only the rows in sight, and still says how many there are", () => {
  const long = `n\n${Array.from({ length: 5000 }, (_, at) => at + 1).join("\n")}\n`;
  render(<File start={long} />);
  const table = screen.getByRole("table", { name: "crew.csv" });
  expect(table.getAttribute("aria-rowcount")).toBe("5001");
  expect(rows().length).toBeLessThan(60);
  const scroller = table.closest<HTMLElement>(".table-view")!;
  scroller.scrollTop = 36 * 3000;
  fireEvent.scroll(scroller);
  expect(column(1)).toContain("3005");
  expect(column(1)).not.toContain("5");
});

it("comments on the lines a row stands on, and marks rows that have one", () => {
  const onComment = vi.fn();
  render(<File start={'a,b\n"x\ny",1\nz,2\n'} comments={[{ start: 4, end: 4 }]} onComment={onComment} />);
  fireEvent.click(screen.getByRole("button", { name: "Comment on row 1" }));
  expect(onComment).toHaveBeenCalledExactlyOnceWith({ start: 2, end: 3 });
  expect(rows().map((row) => row.hasAttribute("data-commented"))).toEqual([false, true]);
});
