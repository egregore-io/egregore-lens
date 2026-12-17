// @vitest-environment jsdom
// T-1774: the Approve sheet's ticket: a preselected chip with Change, and a searchable, ordered picker.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { ApproveTicketField, type ApproveTicketOption } from "./ApproveTicketField";
import { readFileSync } from "node:fs";

afterEach(cleanup);

const options: ApproveTicketOption[] = [
  { id: "T-1765", label: "T-1765 · Docked notes", group: "likely", reason: "Named in the folder" },
  { id: "T-1900", label: "T-1900 · Settings pane", group: "open" },
  { id: "T-1800", label: "T-1800 · Notes drawer", group: "open" },
  { id: "T-1500", label: "T-1500 · Old notes", group: "closed" },
];

function Host(props: { value: string | null; reason?: string | null; onChoose?: (id: string) => void; onSheetKey?: (key: string) => void }) {
  const [value, setValue] = useState(props.value);
  return (
    <div onKeyDown={(event) => props.onSheetKey?.(event.key)}>
      <ApproveTicketField picker={{
        options, value, reason: value === props.value ? props.reason ?? null : null,
        onChoose: (id) => { props.onChoose?.(id); setValue(id); },
      }} />
    </div>
  );
}

it("shows the preselected ticket as a chip with why, and Change opens the picker", () => {
  render(<Host value="T-1765" reason="Named in the folder" />);
  const chip = screen.getByTestId("approve-ticket-chip");
  expect(chip.textContent).toContain("T-1765");
  expect(chip.textContent).toContain("Docked notes");
  expect(chip.textContent).toContain("Named in the folder");
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Change ticket (T-1765)" }));
  expect(screen.getByRole("combobox", { name: "Ticket" })).toBeTruthy();
  expect(screen.getByRole("listbox")).toBeTruthy();
});

it("with nothing preselected the picker is open: likely first, then open, closed behind Show closed", () => {
  render(<Host value={null} />);
  const list = screen.getByRole("listbox");
  expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual([
    "T-1765Docked notesNamed in the folder", "T-1900Settings pane", "T-1800Notes drawer",
  ]);
  expect(list.textContent).toContain("Likely matches");
  fireEvent.click(screen.getByRole("button", { name: "Show closed (1)" }));
  expect(within(list).getAllByRole("option").at(-1)!.textContent).toBe("T-1500Old notes");
  expect(list.textContent).toContain("Closed");
});

it("filters by ref or title words; arrows move and Enter picks", () => {
  const onChoose = vi.fn();
  render(<Host value={null} onChoose={onChoose} />);
  const input = screen.getByRole("combobox", { name: "Ticket" });
  fireEvent.change(input, { target: { value: "notes" } });
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["T-1765Docked notesNamed in the folder", "T-1800Notes drawer"]);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(screen.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
  expect(input.getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option")[1]!.id);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChoose).toHaveBeenCalledWith("T-1800");
  expect(screen.getByTestId("approve-ticket-chip").textContent).toContain("T-1800");
});

it("a ref search finds 1765 without the T-; ArrowUp wraps; no match says so", () => {
  const onChoose = vi.fn();
  render(<Host value={null} onChoose={onChoose} />);
  const input = screen.getByRole("combobox", { name: "Ticket" });
  fireEvent.change(input, { target: { value: "1765" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.keyDown(input, { key: "ArrowUp" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChoose).toHaveBeenCalledWith("T-1800");
  fireEvent.click(screen.getByRole("button", { name: /^Change ticket/ }));
  fireEvent.change(screen.getByRole("combobox", { name: "Ticket" }), { target: { value: "zzz" } });
  expect(screen.getByText("No tickets match")).toBeTruthy();
});

it("Esc closes the picker back to the chip without closing the sheet; clicking a row picks", () => {
  const onSheetKey = vi.fn();
  const onChoose = vi.fn();
  render(<Host value="T-1765" onSheetKey={onSheetKey} onChoose={onChoose} />);
  fireEvent.click(screen.getByRole("button", { name: "Change ticket (T-1765)" }));
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Ticket" }), { key: "Escape" });
  expect(onSheetKey).not.toHaveBeenCalledWith("Escape");
  expect(screen.getByTestId("approve-ticket-chip").textContent).toContain("T-1765");
  expect(onChoose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Change ticket (T-1765)" }));
  fireEvent.click(screen.getByRole("option", { name: /T-1900/ }));
  expect(onChoose).toHaveBeenCalledWith("T-1900");
});

it("Enter in the search never submits the sheet's form", () => {
  const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
  render(<form onSubmit={onSubmit}><Host value={null} /><button type="submit">Approve</button></form>);
  const input = screen.getByRole("combobox", { name: "Ticket" });
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  input.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
});

it("rows are 44px tall on a phone-width pane and on touch screens", () => {
  const css = readFileSync(`${process.cwd()}/src/ui/features/mockups/designRun/designRun.css`, "utf8");
  const rule = ".dr-ticket-row, .dr-ticket-toggle, .dr-ticket-chip .dr-btn { min-height: 44px; }";
  const phone = css.indexOf("@container run (max-width: 540px) {\n  .dr-ticket-row");
  expect(phone).toBeGreaterThan(-1);
  expect(css.slice(phone)).toContain(rule);
  expect(css).toMatch(/@media \(pointer: coarse\) \{\s*\.dr-ticket-row, \.dr-ticket-toggle, \.dr-ticket-chip \.dr-btn \{ min-height: 44px; \}/);
});
