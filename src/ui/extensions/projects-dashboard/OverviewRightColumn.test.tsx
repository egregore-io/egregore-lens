// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ActionTrack, PersistedActionItem, ProjectStatusDigestResult } from "@/runtime/types/projects";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OverviewManagerAvatar, OverviewRightColumn, OverviewTrackRows, type OverviewFleet } from "./OverviewRightColumn";
import { createActionBoardProjectIntegration } from "../action-board/ActionBoardProjectIntegration";
import { overviewTracks } from "./overviewTracks";
import type { OwnedProjectIntegration } from "./projectDependencyState";

import { __actionColumnsTest, builtInColumns } from "../action-board/actionBoardColumns";

afterEach(() => { cleanup(); __actionColumnsTest.reset(); });
const work = { id: "a", name: "Ace", text: "Checking T-7", state: "working" as const, open: vi.fn() };
const idle = { id: "b", name: "Bot", text: null, state: "idle" as const, open: vi.fn() };
const fleet: OverviewFleet = { rows: [work, idle], working: 1, manager: work, partial: false, active: 2, sourceUnknown: false };
const track = (id: string, name: string, position: number, state: ActionTrack["state"] = "active"): ActionTrack => ({
  id, project_id: "p1", name, position, state, ref: "TR-1", created_at: 0, updated_at: 0, summary: "",
});
const task = (id: string, status: string, trackId: string | null, props: Partial<PersistedActionItem> = {}) =>
  ({ id, egregoreProjectId: "p1", status, trackId, ...props }) as PersistedActionItem;
const digest: ProjectStatusDigestResult = {
  project_id: "p1", project_name: "One", summary: "", running_sessions: 0, idle_sessions: 0, open_actions: 0,
  in_progress_actions: 0, waiting_on_user: 0, draft_plans: 0, open_plan_comments: 0, updated_at: 0,
  sessions: [], actions: [], docs: [{ kind: "plans", slug: "roadmap", title: "Roadmap", status: "tracking" }],
};
const tracks = [track("archived", "Retired", 0, "archived"), track("t", "Daemon", 1)];
const items = [task("one", "done", "t"), task("two", "in_review", "t"), task("three", "in_progress", "t"),
  task("child", "done", "t", { parent_id: "one" }), task("other", "done", "t", { egregoreProjectId: "other" }),
  task("dropped", "cancelled", "t"), task("untracked", "todo", null), task("hidden", "done", "archived")];
const provider = createActionBoardProjectIntegration();
const integrations = [{ extension: { id: "lens.action-board" }, integration: { ...provider,
  TrackData: ({ children }) => children({ tracks, status: { state: "current" } }),
} }] as OwnedProjectIntegration[];

it("provides track reads from the official board and counts each story once in the correct track", () => {
  expect(provider.TrackData).toBeTypeOf("function");
  expect(overviewTracks("p1", tracks, items)).toEqual([
    { id: "t", name: "Daemon", done: 1, review: 1, active: 1, remaining: 0, unknown: 0, total: 3 },
    { id: null, name: "No track", done: 0, review: 0, active: 0, remaining: 1, unknown: 0, total: 1 },
  ]);
});

it("opens working and idle agents, shows the PM, track progress and linked plan", () => {
  const onOpenPlan = vi.fn();
  render(<OverviewRightColumn projectId="p1" fleet={fleet} actions={items} actionsUnavailable={false} integrations={integrations}
    statusDigest={digest}
    onOpenPlan={onOpenPlan} />);
  for (const name of ["Working now", "Tracks", "Trackers"]) {
    const panel = screen.getByRole("region", { name });
    expect(panel.classList.contains("lens-panel-surface")).toBe(true);
    expect(within(panel).getByRole("heading").closest(".lens-section-header-count")).toBeTruthy();
  }
  const roster = within(screen.getByRole("region", { name: "Working now" }));
  expect(roster.getByText("Checking T-7")).toBeTruthy();
  expect(roster.getByText("PM")).toBeTruthy();
  fireEvent.click(roster.getByRole("button", { name: /Ace/ }));
  expect(work.open).toHaveBeenCalledOnce();
  expect(roster.queryByText("Bot")).toBeNull();
  fireEvent.click(roster.getByRole("button", { name: /1 idle/i }));
  fireEvent.click(roster.getByRole("button", { name: /Bot/ }));
  expect(idle.open).toHaveBeenCalledOnce();
  expect(within(screen.getByRole("region", { name: "Tracks" })).getByText("1/3")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Roadmap/ }));
  expect(onOpenPlan).toHaveBeenCalledWith("roadmap");
});

it("withholds progress for just the affected track until the custom column kind is available", () => {
  const actions = [task("one", "shipped", "t"), task("two", "done", null)];
  render(<OverviewRightColumn projectId="p1" fleet={fleet} actions={actions} actionsUnavailable={false}
    integrations={integrations} statusDigest={digest} onOpenPlan={vi.fn()} />);
  const panel = within(screen.getByRole("region", { name: "Tracks" }));
  expect(panel.queryByText("0/1")).toBeNull();
  expect(panel.getByText("Partial")).toBeTruthy();
  expect(panel.getByRole("listitem", { name: /Daemon.*1 unknown/i }).title).not.toContain("1 remaining");
  expect(panel.getByText("1/1")).toBeTruthy();
  const base = builtInColumns("p1");
  const done = base.columns.find(column => column.kind === "done")!;
  act(() => __actionColumnsTest.publish({ ...base, columns: [...base.columns, { ...done, id: "shipped" }] }));
  expect(panel.queryByText("Partial")).toBeNull();
  expect(panel.getAllByText("1/1")).toHaveLength(2);
});

it("uses the shared avatar action and PM badge for its designated manager", () => {
  const enter = vi.fn();
  render(<OverviewManagerAvatar fleet={{ ...fleet, manager: { ...work, open: enter } }} projectName="One" />);
  const pm = screen.getByRole("button", { name: "Chat with Ace, project manager of One" });
  expect(pm.classList.contains("lens-icon-button")).toBe(true);
  expect(within(pm).getByText("PM").classList.contains("lens-chip")).toBe(true);
  fireEvent.click(pm);
  expect(enter).toHaveBeenCalledOnce();
});

it("gives each word under the tracks the swatch of the bar colour it names, at a glance as in the panel (Scribe gate 2, fix 3)", () => {
  // At a glance the rows sit outside the widget panel; the swatch and the bar share one ink there too.
  const { container } = render(<section className="lens-glance-tracks">
    <OverviewTrackRows projectId="p1" actions={items} actionsUnavailable={false} integrations={integrations} />
  </section>);
  const legend = container.querySelector(".overview-track-legend")!;
  const entries = [...legend.children].map(entry => {
    const swatch = entry.querySelector("i[data-kind]")!;
    return [entry.textContent, swatch.getAttribute("data-kind"), swatch.getAttribute("data-activity-tone")];
  });
  expect(entries).toEqual([["done", "done", "good"], ["in review", "review", "accent"], ["in progress", "active", "warning"]]);
  const bar = container.querySelector(".overview-track-bar")!;
  for (const [, kind, tone] of entries) {
    expect(bar.querySelector(`i[data-kind="${kind}"]`)?.getAttribute("data-activity-tone")).toBe(tone);
    expect(bar.querySelector<HTMLElement>(`i[data-kind="${kind}"]`)?.dataset.workStatus)
      .toBe({ done: "done", review: "in_review", active: "in_progress" }[kind!]);
  }
  const css = readFileSync(resolve(__dirname, "OverviewRightColumn.css"), "utf8");
  expect(css).toMatch(/:is\(\.overview-track-bar, \.overview-track-legend\) i\[data-kind\] \{ background: var\(--activity-ink\); \}/);
  expect(css).not.toMatch(/\.overview-side-panel i\[data-kind\]/);
});
