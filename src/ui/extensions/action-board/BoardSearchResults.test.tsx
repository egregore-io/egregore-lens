// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardSearchResults } from "./BoardSearchResults";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";

const a = { ...EMPTY_DRAFT, title: "First", ref: "T-1", id: "a", egregoreProjectId: "p" } as ActionItem;
const b = { ...a, id: "b", title: "Second", ref: "T-2" };
const outside = { ...b, id: "c", egregoreProjectId: "other" };
const props = {
  query: "release", scope: "p", projectName: "Renamed", visible: [a], items: [a, b, outside], onOpen: vi.fn(),
};
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

it("joins ranked hits to current tickets, preserving project and visibility on Search everything", async () => {
  const search = vi.fn().mockResolvedValue({ matches: [
    { itemId: "c", passage: "Other project" },
    { itemId: "hidden", passage: "Hidden" },
    { itemId: "b", passage: "Release date" },
    { itemId: "a", passage: "<img> test [.*]", highlight: "[.*]" },
    { itemId: "a", passage: "Duplicate" },
  ] });
  const { container, rerender } = render(<BoardSearchResults {...props} search={search} />);
  await settle();
  expect(search).toHaveBeenCalledWith({ query: "release", projectId: "p", limit: 100 });
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("mark")?.textContent).toBe("[.*]");
  fireEvent.click(screen.getByRole("checkbox", { name: "Search everything" }));
  expect(screen.getAllByRole("button").map(row => row.querySelector("strong")?.textContent)).toEqual(["Second", "First"]);
  expect(container.querySelector("mark")?.textContent).toBe("Release");
  fireEvent.click(screen.getByRole("button", { name: /T-2/ }));
  expect(props.onOpen).toHaveBeenCalledWith("b");
  rerender(<BoardSearchResults {...props} items={[a]} search={search} />);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(search).toHaveBeenCalledOnce();
});

it("ignores late responses and never treats an error as an empty search", async () => {
  let finish!: (result: unknown) => void;
  const search = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("private backend detail"))
    .mockResolvedValue({ matches: [] });
  const { rerender } = render(<BoardSearchResults {...props} search={search} />);
  await settle();
  rerender(<BoardSearchResults {...props} query="new" search={search} />);
  await settle();
  await act(async () => { finish({ matches: [{ itemId: "a", passage: "Obsolete" }] }); });
  expect(screen.getByRole("alert").textContent).not.toContain("private");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await settle();
  expect(screen.getByRole("status").textContent).toBe("No matching tickets");
});
