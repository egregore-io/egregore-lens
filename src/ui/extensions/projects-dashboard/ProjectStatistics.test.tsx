// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readProjectStatistics, type ProjectStatisticsSnapshot as Snapshot } from "@/ui/extensions/host";
import { ProjectStatistics } from "./ProjectStatistics";

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  readProjectStatistics: vi.fn(),
}));
const read = vi.mocked(readProjectStatistics);
const start = new Date(2026, 11, 8).getTime();
const end = new Date(2026, 11, 14, 14).getTime();
const base: Snapshot = {
  project_id: "a", days: 7, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  start_ms: start, end_ms: end, total: 0, missing: 0, tickets: [], builds: [], reviews: [],
  partial: false,
};
const view = (id = "a") => <ProjectStatistics projectId={id} name={id} onBack={vi.fn()} />;
beforeEach(() => {
  read.mockReset();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {configurable: true, value(this: HTMLDialogElement) {
    this.open = true;
  }});
});
afterEach(() => { cleanup(); Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal"); });

it("uses measured closures and completed runs as denominators and retains repeat reviews", async () => {
  read.mockResolvedValue({
    ...base, total: 3,
    tickets: [60, 180, null].map((cycle_minutes, i) =>
      ({ ref: "T-" + i, assignee: "Lin", opened_ms: start, closed_ms: end, cycle_minutes })),
    reviews: (["passed", "held", "held"] as const).map(verdict => ({ ref: "T-1", at_ms: end, verdict })),
    builds: (["passed", "interrupted", "failed", "unknown"] as const).map(status =>
      ({ ref: "T-1", run_id: "run-" + status, at_ms: end, status })),
  });
  render(view());
  await screen.findByText("2.0h");
  screen.getByText("Cycle measured on 2 of 3 closures");
  screen.getByText("33%");
  screen.getByText(/50% passed \(1 of 2 completed\)/);
  screen.getByText(/1 failed · 1 interrupted · 1 unknown/);
  fireEvent.click(screen.getByRole("button", { name: /Held/ }));
  expect(within(screen.getByRole("dialog")).getAllByText("T-1")).toHaveLength(2);
});

it("ignores obsolete period responses and distinguishes missing measurements from zero", async () => {
  let finish!: (s: Snapshot) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...base, days: 14, start_ms: new Date(2026, 11, 1).getTime() });
  render(view());
  fireEvent.click(screen.getByText("14 days"));
  await screen.findByText(/No linked build results/);
  await act(async () => finish({ ...base, total: 999 }));
  expect(screen.getAllByRole("button", { name: /0 opened · 0 closed/ })).toHaveLength(14);
  screen.getByText(/0 eligible tickets/);
  expect(screen.queryByText(/999 eligible/)).toBeNull();
  // Median cycle + 4 Model usage figures (no analytics runtime in this test) + one more Board dash.
  expect(screen.getAllByText("—")).toHaveLength(6);
  // Model usage and Work (T-1776) both say so; Work keeps its groupings.
  expect(screen.getAllByText(/needs the desktop app's analytics engine/)).toHaveLength(2);
  const work = screen.getByTestId("project-work-usage");
  expect(within(within(work).getByRole("group", { name: "Group by" })).getAllByRole("button").map(b => b.textContent))
    .toEqual(["Ticket", "Role", "Episode", "Review rounds"]);
});

it("refuses another project's records and supports retry and day inspection", async () => {
  read.mockResolvedValueOnce({ ...base, project_id: "b" }).mockResolvedValueOnce({ ...base, partial: true });
  render(view());
  fireEvent.click(await screen.findByText("Retry"));
  await screen.findByText(/Partial snapshot/);
  fireEvent.click(screen.getAllByRole("button", { name: /opened · 0 closed/ })[0]);
  expect(within(screen.getByRole("dialog")).getAllByText("None recorded.")).toHaveLength(2);
});

it("reuses the same Board period and keeps it visible during a change-triggered refresh", async () => {
  const owner = {};
  let finish!: (s: Snapshot) => void;
  read.mockResolvedValueOnce(base).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const panel = (revision: string) => <ProjectStatistics projectId="a" name="Atlas" owner={owner} revision={revision} onBack={vi.fn()} />;
  const first = render(panel("one"));
  await screen.findByText(/0 eligible tickets/);
  first.unmount();
  const next = render(panel("one"));
  expect(screen.getByText(/0 eligible tickets/)).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  next.rerender(panel("two"));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/0 eligible tickets/)).toBeTruthy();
  await act(async () => finish({ ...base, total: 4 }));
  await screen.findByText(/4 eligible tickets/);
});
