// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectActivityEntry, ProjectActivityListInput } from "@/ui/extensions/host";
import { OverviewActivity } from "./OverviewActivity";

const openTask = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", async importOriginal => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(), useOpenTaskTabOptional: () => openTask,
}));
afterEach(cleanup);
const entry = (n: number): ProjectActivityEntry => ({
  id: String(n), kind: "review", source_kind: "action_item_update", auto: false, created_at: Date.now()-n*1000,
  actor: "Bravo", summary: `Ready for review ${n}`, target_kind: "ticket", target_ref: `T-${n}`, target_id: `t${n}`,
  ticket_ref: `T-${n}`, ticket_id: `t${n}`,
});
function page(items: ProjectActivityEntry[], next_cursor: string|null = null) {
  return {items, actors: [], kinds: [], next_cursor, has_more: !!next_cursor};
}

it("shows at most six key changes, expands the list, pages and switches to Everything", async () => {
  const fetcher = vi.fn(async (request: ProjectActivityListInput) => {
    if (request.overview === "everything") return page([{...entry(99), kind: "minor", summary:"Edited title"}]);
    if (request.before_cursor) return page([entry(9)]);
    return page(Array.from({length:8},(_,i)=>entry(i+1)), "older");
  });
  render(<OverviewActivity projectId="alpha" fetcher={fetcher} />);
  await screen.findByText("Ready for review 1");
  expect(screen.queryByText("Ready for review 7")).toBeNull();
  expect(screen.queryByText("Ready for review 8")).toBeNull();
  expect(document.querySelectorAll(".oa-list > li")).toHaveLength(6);
  fireEvent.click(screen.getByRole("button", {name:/See all/}));
  expect(await screen.findByText("Ready for review 8")).toBeTruthy();
  if (!screen.queryByText("Ready for review 9")) fireEvent.click(screen.getByRole("button",{name:"Load older"}));
  expect(await screen.findByText("Ready for review 9")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:/Open T-9/}));
  expect(openTask).toHaveBeenCalledWith("T-9");
  fireEvent.click(screen.getByRole("button",{name:"Show less"}));
  expect(document.querySelectorAll(".oa-list > li")).toHaveLength(6);
  expect(screen.queryByText("Ready for review 9")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Everything"}));
  await screen.findByText("Edited title");
  expect(screen.queryByText("Ready for review 1")).toBeNull();
  expect(fetcher.mock.calls.every(([input])=>input.project_id === "alpha")).toBe(true);
});

it("opens and collapses batch evidence and retires it on a project switch", async () => {
  const bulk = {...entry(5), kind:"bulk", summary:"Unassigned 3 tickets", batch_id:"a", batch_size:3};
  const fetcher = vi.fn(async (input: ProjectActivityListInput) =>
    page(input.project_id !== "alpha" ? [] : input.batch_id ? [entry(2), entry(3), entry(4)] : [bulk]));
  const view = render(<OverviewActivity projectId="alpha" fetcher={fetcher} />);
  const disclosure = await screen.findByRole("button",{name:/Unassigned 3 tickets/});
  disclosure.focus();
  fireEvent.click(disclosure);
  const member = await screen.findByRole("button",{name:/Open T-2/});
  expect(document.activeElement).toBe(disclosure);
  fireEvent.click(member);
  expect(openTask).toHaveBeenLastCalledWith("T-2");
  fireEvent.click(screen.getByRole("button",{name:/Unassigned 3 tickets/}));
  expect(screen.queryByRole("button",{name:/Open T-2/})).toBeNull();
  view.rerender(<OverviewActivity projectId="beta" fetcher={fetcher} />);
  await waitFor(()=>expect(screen.queryByText("Unassigned 3 tickets")).toBeNull());
});

it("uses shared activity tones and controls and keeps focus on reference controls", async () => {
  const kinds = ["review", "verdict", "held", "column_waiting", "minor"];
  const fetcher = async () => page(kinds.map((kind, index) => ({ ...entry(index), kind })));
  render(<OverviewActivity projectId="alpha" fetcher={fetcher} />);
  expect(screen.getByRole("region", { name: "Activity" }).classList.contains("lens-panel-surface")).toBe(true);
  expect(screen.getByRole("heading", { name: "What changed" }).closest(".lens-section-header-count")).toBeTruthy();
  expect(screen.getByRole("group", { name: "Activity filter" }).classList.contains("lens-pill-group")).toBe(true);
  for (const [label, tone] of [["Moved to review", "accent"], ["Passed review", "good"], ["Review held", "warning"], ["Moved to a column currently used for waiting tickets", "warning"], ["Change", "neutral"]]) {
    const glyph = await screen.findByTitle(label);
    expect(glyph.dataset.activityTone).toBe(tone);
    expect(glyph.closest('[role="button"],button')).toBeNull();
    expect(glyph.closest(".lens-row")).toBeTruthy();
  }
  expect(screen.getByRole("button", { name: "Open T-0" }).classList.contains("lens-chip")).toBe(true);
});
