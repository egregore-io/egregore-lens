import { describe, expect, it, vi } from "vitest";
import { editFor, emptyHistory, recordChange, saveChange, takeRedo, takeUndo, type TextChange } from "./designRunEdits";

const anchor = { page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.05, key: "element:0.1" };
const at = { revision: "c3", screen: "agents", state: "default", viewport: "desktop" };
const first: TextChange = { path: "/w/r/revisions/c3/agents.html", key: "element:0.1", anchor, from: "Agents", to: "Your agents", at };
const second: TextChange = { ...first, from: "Your agents", to: "Team" };

describe("design run text edits (5.3)", () => {
  it("undoes and redoes in order, and a new edit clears redo", () => {
    let h = recordChange(recordChange(emptyHistory, first), second);
    const u1 = takeUndo(h)!;
    expect(u1.change).toBe(second);
    h = u1.history;
    expect(takeUndo(h)!.change).toBe(first);
    const firstResult = takeRedo(h)!;
    expect(firstResult.change).toBe(second);
    expect(recordChange(h, first).redo).toEqual([]);
    expect(takeUndo(emptyHistory)).toBeNull();
    expect(takeRedo(emptyHistory)).toBeNull();
  });

  it("saves each step as a review edit on the newest version; undo is the inverse edit", async () => {
    const api = { open: vi.fn(async () => ({ versions: [{ number: 1 }, { number: 2 }] })), edit: vi.fn(async (_input: unknown) => undefined) };
    await saveChange(api, first, false);
    await saveChange(api, first, true);
    expect(api.edit.mock.calls.map(([input]) => input)).toEqual([
      { path: first.path, version: 2, edits: [{ key: first.key, page: 1, before: "Agents", after: "Your agents", anchor }] },
      { path: first.path, version: 2, edits: [{ key: first.key, page: 1, before: "Your agents", after: "Agents", anchor }] },
    ]);
    expect(editFor(second, false)).toMatchObject({ before: "Your agents", after: "Team" });
  });
});
