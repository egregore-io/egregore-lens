// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LensRuntimeContract } from "@/runtime";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { UnattributedNeeds } from "./UnattributedNeeds";

const state = vi.hoisted(() => ({ visit: 1, list: vi.fn(), resolve: vi.fn() }));
const board = { listBoardUnattributed: state.list, resolveBoardUnattributed: state.resolve } as unknown as LensRuntimeContract["actionItems"];
vi.mock("@/ui/extensions/host", () => ({
  currentActionItemsDoor: () => board,
  currentActionItemsVisit: () => state.visit,
  captureBoardIntent: () => ({ visit: state.visit }),
  boardIntentCurrent: (intent: { visit: number }) => intent.visit === state.visit,
  dispatchBoardGesture: async (_intent: unknown, write: () => Promise<unknown>, opts: { writable(): string | null }) => {
    if (opts.writable()) throw new Error("Retired");
    return write();
  },
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); state.visit = 1; });

function show(extra: Partial<PersistedActionItem>[] = []) {
  const snapshot = { visit: 1, items: [{ id: "real-id", ref: "T-7", title: "Real ticket" }, ...extra] as PersistedActionItem[] };
  const source = { getSnapshot: () => snapshot, subscribe: () => () => {} };
  state.list.mockResolvedValue({ items: [{ id: "u1", label: "Plan", kind: "doc", reason: "No match", seenAtMs: 100 }] });
  render(<UnattributedNeeds board={board} source={source} refreshKey={0} />);
}

it("accepts all ticket kinds across projects and subtasks, but not ideas", async () => {
  state.resolve.mockResolvedValue({ok:true});
  show([
    { id: "legacy", kind: "epic", title: "Old parent", project: "Other" },
    { id: "story", kind: "story", title: "Old story" },
    { id: "child", parent_id: "legacy", title: "Child", status: "done" },
    { id: "idea", idea: true, title: "Idea" },
  ]);
  const picker = await screen.findByRole("combobox");
  expect(screen.getAllByRole("option").map(option => (option as HTMLOptionElement).value))
    .toEqual(["", "real-id", "legacy", "story", "child"]);
  fireEvent.change(picker, { target: { value: "legacy" } });
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  expect(state.resolve).toHaveBeenCalledWith({ id: "u1", action:"link", itemId:"legacy" });
});

it.each(["link", "dismiss"])("uses the row id and confirmed ticket for %s, then rereads", async action => {
  state.resolve.mockResolvedValue({ok:true});
  show();
  const picker = await screen.findByRole("combobox");
  state.list.mockResolvedValue({ items: [] });
  fireEvent.change(picker, { target: { value: "real-id" } });
  fireEvent.click(screen.getByRole("button", { name: action === "link" ? "Link" : "Dismiss" }));
  expect(state.resolve).toHaveBeenCalledWith(action === "link" ?
    { id: "u1", action, itemId: "real-id" } : { id: "u1", action });
  await waitFor(() => expect(state.list).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("opens an audit drawer for post-grace work and closes without resolving it", async () => {
  show();
  await screen.findByRole("combobox");
  fireEvent.click(screen.getByRole("button", {name: "Audit"}));
  expect(await screen.findByRole("dialog", { name: "Attribution audit" })).toBeTruthy();
  expect(state.list).toHaveBeenLastCalledWith({includeWithinGrace: false, limit: 100});
  fireEvent.click(screen.getByRole("button", {name:"Close"}));
  expect(state.resolve).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("ignores a retained gesture after a runtime change", async () => {
  show();
  const dismiss = await screen.findByRole("button", { name: "Dismiss" });
  state.visit++;
  fireEvent.click(dismiss);
  expect(state.resolve).not.toHaveBeenCalled();
});

it("keeps a refused item available for correction", async () => {
  state.resolve.mockResolvedValue({ok:false,code:"INVALID_INPUT",message:"No longer writable"});
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("combobox")).toBeTruthy();
});
