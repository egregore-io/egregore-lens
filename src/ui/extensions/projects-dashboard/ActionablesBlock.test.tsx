// @vitest-environment jsdom
// The Overview's Actionables (Owner 2026-11-25): at the very top of the Action
// Board widget, never folded, every kind of thing waiting on the person,
// longest waiting first; each row its kind mark, title, who asks, how long
// and its one action (hover: why). A click opens it where it lives. Empty:
// one quiet line.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectActionables } from "@/ui/extensions/host";
import { ActionablesBlock } from "./ActionablesBlock";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

afterEach(cleanup);

const list = projectActionables({
  projectId: "p1",
  now: NOW,
  tickets: [
    { id: "t1", ref: "T-1", title: "Gateway r9 fixes", description: "", status: "in_review", egregoreProjectId: "p1",
      assignee: { id: "owner" }, origin: { id: "triage" }, createdAt: NOW - 9 * HOUR, updatedAt: NOW - HOUR, statusChangedAt: NOW - 5 * HOUR },
    { id: "t2", ref: "T-2", title: "Recorder window", description: "", status: "todo", egregoreProjectId: "p1",
      assignee: { id: "nimbus" }, createdAt: NOW - 9 * HOUR, updatedAt: NOW - HOUR },
  ],
  decisions: [{ id: "d1", ref: "D-45", title: "Which recorder owns the window?", askedBy: { label: "triage" }, createdAt: NOW - 8 * HOUR }],
  discussions: [{ taskId: "t2", threadId: "th1", state: "open",
    latest: { id: "e1", preview: "Is 4 GB per agent?", author: { kind: "agent", label: "nimbus" }, createdAt: NOW - 3 * HOUR, addressedToPerson: true } },
    // An agent's note sent to nobody: never an actionable.
    { taskId: "t2", threadId: "th2", state: "open",
      latest: { id: "e2", preview: "Moved: history of T-2", author: { kind: "agent", label: "triage" }, createdAt: NOW - 6 * HOUR } }],
});

describe("ActionablesBlock", () => {
  it("lists every kind, longest waiting first, with mark, who, how long and the action", () => {
    render(<ActionablesBlock items={list} onOpen={vi.fn()} />);
    const block = screen.getByRole("region", { name: "Actionables" });
    expect(within(block).getByText("3")).toBeTruthy();
    const rows = within(block).getAllByRole("button", { name: /^Open / });
    expect(rows.map((row) => row.getAttribute("data-kind"))).toEqual(["decision", "ticket", "discussion"]);
    expect(rows[0]!.textContent).toContain("D-45");
    expect(rows[0]!.textContent).toContain("Which recorder owns the window?");
    expect(rows[0]!.textContent).toContain("triage");
    expect(rows[0]!.textContent).toContain("8h");
    expect(rows[0]!.querySelector("[data-action]")!.textContent).toBe("Decide");
    expect(rows[1]!.querySelector("[data-action]")!.textContent).toBe("Review");
    expect(rows[2]!.querySelector("[data-action]")!.textContent).toBe("Answer");
    expect(rows[2]!.getAttribute("title")).toMatch(/neon asked: Is 4 GB per agent\?/);
    // The reason is on the row.
    expect(rows.map((row) => row.querySelector(".lens-actionables-reason")!.textContent)).toEqual(["Open decision", "In review with you", "Asked you"]);
  });

  it("opens a row where it lives", () => {
    const onOpen = vi.fn();
    render(<ActionablesBlock items={list} onOpen={onOpen} />);
    fireEvent.click(screen.getAllByRole("button", { name: /^Open / })[2]!);
    expect(onOpen).toHaveBeenCalledWith(list[2], expect.any(HTMLElement));
  });

  it("says nothing waits in one quiet line, and stays unfolded", () => {
    render(<ActionablesBlock items={[]} onOpen={vi.fn()} />);
    const block = screen.getByRole("region", { name: "Actionables" });
    expect(block.textContent).toContain("Nothing waiting on you");
    expect(within(block).queryByRole("button", { name: /Fold|Unfold/ })).toBeNull();
  });
});
