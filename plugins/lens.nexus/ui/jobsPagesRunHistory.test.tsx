// @vitest-environment jsdom
// Jobs pages: job page, run history, custom schedule and the owner row.
import { ThemeScope } from "@lens/plugin";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { jobStatus, machineTimeZone, scheduleParts } from "./JobParts";
import { planSchedule } from "./LoopSchedule";
import { resetLoopsCacheForTest, type LoopEntry, type LoopRow, type LoopsBackend } from "./loopsApi";

afterEach(() => {
  cleanup();
  resetLoopsCacheForTest();
});

const job: LoopRow = {
  id: "0123456789abcdef0123456789abcdef", name: "Morning review", kind: "reminder", command: "Check the Lens review queue.",
  target: "agent:planner", delivery: "wake", schedule: "Daily at 09:00", project: "lens", owner_kind: "agent", owner_id: "planner",
  scheduler: "systemd", unit: "lens-nexus-loop-x.timer", origin: "managed", enabled: true, made_by: "You",
  result: "success", last_run: null, next_run: null, attention: null, changed_at: null, allowed_actors: [],
};

function backendWith(entries: () => LoopEntry[]) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "loops_list") return { loops: [job], candidates: [], scheduler: "systemd", companion_ready: true };
    if (verb === "loops_history") return { entries: entries() };
    return { id: args?.loopId ?? "new-id" };
  });
  return { invoke, backend: { invoke } as LoopsBackend };
}

describe("Jobs pages: wording helpers", () => {
  it("splits a schedule into the big clock and its cadence", () => {
    expect(scheduleParts("Daily at 09:00")).toEqual({ clock: "09:00", cadence: "Every day" });
    expect(scheduleParts("Weekdays at 9:00 PM")).toEqual({ clock: "21:00", cadence: "Every weekday" });
    expect(scheduleParts("Mondays at 07:30")).toEqual({ clock: "07:30", cadence: "Every Monday" });
    expect(scheduleParts("Every 15 minutes")).toEqual({ clock: "Every 15 minutes", cadence: "" });
    expect(scheduleParts(null)).toEqual({ clock: "Always on", cadence: "" });
  });

  it("gives every job one status pill", () => {
    expect(jobStatus(job)).toEqual({ label: "On", tone: "good" });
    expect(jobStatus({ ...job, kind: "watcher" })).toEqual({ label: "Running", tone: "good" });
    expect(jobStatus({ ...job, enabled: false })).toEqual({ label: "Paused", tone: "warning" });
    expect(jobStatus({ ...job, attention: "Last run failed" })).toEqual({ label: "Last run failed", tone: "warning" });
  });

  it("builds only schedules the job grammar accepts", () => {
    const days = (picked: number[]) => [0, 1, 2, 3, 4, 5, 6].map(i => picked.includes(i));
    expect(planSchedule({ repeat: "Weekly", days: days([0, 1, 2, 3, 4]), time: "09:00", custom: "" })).toBe("Weekdays at 09:00");
    expect(planSchedule({ repeat: "Weekly", days: days([0, 1, 2, 3, 4, 5, 6]), time: "09:00", custom: "" })).toBe("Daily at 09:00");
    expect(planSchedule({ repeat: "Weekly", days: days([2]), time: "08:15", custom: "" })).toBe("Wednesdays at 08:15");
    expect(planSchedule({ repeat: "Weekly", days: days([0, 2]), time: "09:00", custom: "" })).toBe("Mon, Wed at 09:00");
    expect(planSchedule({ repeat: "Weekly", days: days([]), time: "09:00", custom: "" })).toBeNull();
    expect(planSchedule({ repeat: "Every hour", days: days([]), time: "", custom: "" })).toBe("Every hour");
    expect(planSchedule({ repeat: "Custom", days: days([]), time: "", custom: " Every 15 minutes " })).toBe("Every 15 minutes");
  });
});

describe("Jobs pages: job page, run history, custom schedule and owner row", () => {
  it("shows the job page with its big clock, machine time zone and owner row that opens the exact agent", async () => {
    const { backend } = backendWith(() => [{ at: new Date().toISOString(), result: "success", message: "Delivered to planner" }]);
    const onOpenAgent = vi.fn();
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={backend} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} onOpenAgent={onOpenAgent} /></ThemeScope>);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect Morning review" }));
    const page = within(await screen.findByRole("region", { name: "Inspect Morning review" }));
    expect(page.getByText("Lens · Reminder")).toBeTruthy();
    expect(page.getByText("09:00")).toBeTruthy();
    expect(page.getByText(`Every day · ${machineTimeZone().label}`)).toBeTruthy();
    expect(page.getByText("Wake agent")).toBeTruthy();
    expect(page.getByText("Owner and you")).toBeTruthy();
    expect(await page.findByText("Delivered to planner")).toBeTruthy();
    fireEvent.click(page.getByRole("button", { name: "Open planner" }));
    expect(onOpenAgent).toHaveBeenCalledWith("agent:planner");
    expect(page.getByText("Owner and recipient")).toBeTruthy();
  });

  it("opens run history, expands a run's output or reason, and reports when Refresh finds nothing newer", async () => {
    const entries: LoopEntry[] = [
      { at: "2026-12-16T01:30:00Z", result: "success", message: "3 accounts checked\nCodex · Studio 72% left" },
      { at: "2026-12-16T01:00:00Z", result: "failed", message: "Provider unavailable" },
    ];
    const { backend, invoke } = backendWith(() => entries);
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={backend} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} /></ThemeScope>);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect Morning review" }));
    fireEvent.click(within(await screen.findByRole("region", { name: "Inspect Morning review" })).getByRole("button", { name: "Run history" }));
    const history = within(await screen.findByRole("region", { name: "Run history for Morning review" }));
    expect(history.getByText("Inspect the outcome of each scheduled check.")).toBeTruthy();
    expect(history.getByText("Success")).toBeTruthy();
    expect(history.getByText("Failed")).toBeTruthy();
    const success = history.getByText("3 accounts checked").closest("button")!;
    fireEvent.click(success);
    expect(success.getAttribute("aria-expanded")).toBe("true");
    expect(history.getByText(/Codex · Studio 72% left/)).toBeTruthy();
    fireEvent.click(history.getAllByText("Provider unavailable")[0]!.closest("button")!);
    expect(history.getAllByText("Provider unavailable").length).toBe(2);
    const reads = invoke.mock.calls.filter(([verb]) => verb === "loops_history").length;
    fireEvent.click(history.getByRole("button", { name: "Refresh" }));
    expect(await history.findByText("No newer runs.")).toBeTruthy();
    expect(invoke.mock.calls.filter(([verb]) => verb === "loops_history").length).toBe(reads + 1);
    fireEvent.click(history.getByRole("button", { name: "Job details" }));
    expect(await screen.findByRole("region", { name: "Inspect Morning review" })).toBeTruthy();
  });

  it("picks Monday to Friday on the custom schedule page and saves it with the new job", async () => {
    const { backend, invoke } = backendWith(() => []);
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={backend} projectId="lens" projectName="Lens" targets={["agent:planner"]} onOpenAllJobs={vi.fn()} /></ThemeScope>);
    fireEvent.click(await screen.findByRole("button", { name: "New job" }));
    let form = within(screen.getByRole("form", { name: "New job" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Weekday review" } });
    fireEvent.change(form.getByLabelText("Message"), { target: { value: "Review the queue." } });
    fireEvent.change(form.getByLabelText("When"), { target: { value: "pick" } });

    const schedule = within(screen.getByRole("region", { name: "Custom schedule" }));
    fireEvent.change(schedule.getByLabelText("Repeat"), { target: { value: "Weekly" } });
    for (const day of ["Mon", "Wed"]) fireEvent.click(schedule.getByLabelText(day));
    expect(schedule.getByRole("button", { name: "Use schedule" }).hasAttribute("disabled")).toBe(false);
    for (const day of ["Tue", "Thu", "Fri"]) fireEvent.click(schedule.getByLabelText(day));
    expect((schedule.getByLabelText("Time zone") as HTMLSelectElement).disabled).toBe(false);
    expect(schedule.getByText("Quiet · Lens")).toBeTruthy();
    fireEvent.click(schedule.getByRole("button", { name: "Use schedule" }));

    form = within(screen.getByRole("form", { name: "New job" }));
    expect((form.getByLabelText("When") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe("Weekdays at 09:00");
    fireEvent.click(form.getByRole("button", { name: "Create job" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_save", { draft: expect.objectContaining({
      name: "Weekday review", schedule: "Weekdays at 09:00", project: "lens",
    }) }));
  });

  it("refuses to save a woken job without a target agent", async () => {
    const { backend, invoke } = backendWith(() => []);
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={backend} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} /></ThemeScope>);
    fireEvent.click(await screen.findByRole("button", { name: "New job" }));
    const form = within(screen.getByRole("form", { name: "New job" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Wake nobody" } });
    fireEvent.change(form.getByLabelText("Message"), { target: { value: "Hello" } });
    fireEvent.change(form.getByLabelText("Delivery"), { target: { value: "wake" } });
    fireEvent.click(form.getByRole("button", { name: "Create job" }));
    expect(await form.findByText("Choose a target agent to wake.")).toBeTruthy();
    expect(invoke.mock.calls.some(([verb]) => verb === "loops_save")).toBe(false);
  });
});
