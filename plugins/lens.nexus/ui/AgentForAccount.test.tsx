// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AgentForAccount, type AgentElsewhere } from "./AgentForAccount";
import type { NexusSnapshot } from "./store";

afterEach(cleanup);
const snapshot = { avatars: new Map() } as unknown as NexusSnapshot;
const agent = (agentId: string, name: string, fromLabel = "Personal"): AgentElsewhere => ({ agentId, name, fromLabel, member: null });
const show = (agents: AgentElsewhere[]) => {
  const choose = vi.fn(), close = vi.fn(), sheet = vi.fn();
  render(<div onKeyDown={sheet}><p>Page</p><span><AgentForAccount agents={agents} providerLabel="Claude" snapshot={snapshot} choose={choose} close={close} /></span></div>);
  return { choose, close, sheet, find: () => screen.getByRole("combobox", { name: "Find an agent" }) };
};
const names = () => screen.queryAllByRole("option").map(({ title }) => title);

it("lists everybody by whole name, those without one last and never by their id", () => {
  show([agent("a_9f3c", "a_9f3c"), agent("two", "Reviewer of the harbour pages"), agent("one", "Builder"),
    ...Array.from({ length: 40 }, (_, index) => agent(`more-${index}`, `Crew ${String(index).padStart(2, "0")}`))]);
  expect(names()).toHaveLength(43);
  expect(names()[0]).toBe("Builder");
  expect(names()).toContain("Reviewer of the harbour pages");
  expect(names().at(-1)).toBe("Agent without a name");
  expect(document.body.textContent).not.toContain("a_9f3c");
});

it("finds by name and by the account an agent is on, and says when there is nobody", () => {
  const { find } = show([agent("one", "Builder"), agent("two", "Reviewer", "Studio"), agent("three", "Bookkeeper", "Studio")]);
  fireEvent.change(find(), { target: { value: "b" } });
  expect(names()).toEqual(["Bookkeeper", "Builder"]);
  fireEvent.change(find(), { target: { value: "studio rev" } });
  expect(names()).toEqual(["Reviewer"]);
  fireEvent.change(find(), { target: { value: "nobody" } });
  expect(names()).toEqual([]);
  expect(screen.getByRole("status").textContent).toBe("Nobody with that name.");
});

it("is used with the keys alone, and Escape closes only the list", () => {
  const { choose, close, sheet, find } = show([agent("one", "Builder"), agent("two", "Reviewer")]);
  expect(document.activeElement).toBe(find());
  fireEvent.keyDown(find(), { key: "ArrowDown" });
  fireEvent.keyDown(find(), { key: "Enter" });
  expect(choose).toHaveBeenCalledWith("two");
  sheet.mockClear();
  fireEvent.keyDown(find(), { key: "Escape" });
  expect(close).toHaveBeenCalledTimes(1);
  expect(sheet).not.toHaveBeenCalled();
});

it("closes when one presses beside it, and stays while one presses in it", () => {
  const { close, find } = show([agent("one", "Builder")]);
  fireEvent.pointerDown(find());
  expect(close).not.toHaveBeenCalled();
  fireEvent.pointerDown(screen.getByText("Page"));
  expect(close).toHaveBeenCalledTimes(1);
});
