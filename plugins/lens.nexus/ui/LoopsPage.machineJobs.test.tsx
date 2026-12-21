// @vitest-environment jsdom
// Jobs safety on the redesigned machine-wide Jobs view (Nexus > Jobs). Ported
// from the retired project "Global" fold cases in LoopsPage.fold.test.tsx: the
// redesign shows machine-wide jobs only here, mounted the way Dashboard mounts it
// (no projectId), so the machine catalog `loops_list {}` is this view's source.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { notifyLoopsChanged, resetLoopsCacheForTest, type LoopCandidate, type LoopRow, type LoopsBackend, type LoopsList } from "./loopsApi";

const machineLoop: LoopRow = {
  id: "global-housekeeping",
  name: "Global housekeeping",
  kind: "script",
  command: "/usr/local/bin/housekeeping.sh",
  target: null,
  delivery: "quiet",
  schedule: "hourly",
  enabled: true,
  made_by: "operator",
  project: null,
  scheduler: "systemd",
  unit: "lens-nexus-loop-global-housekeeping.timer",
  origin: "managed",
  result: "success",
  last_run: null,
  next_run: null,
  attention: null,
  changed_at: null,
};

const otherLoop: LoopRow = {
  ...machineLoop,
  id: "lens-branch-check",
  name: "Lens branch check",
  kind: "reminder",
  command: "Check Lens branches",
  target: "coordinator",
  project: "lens",
  unit: "lens-nexus-loop-lens-branch-check.timer",
};

const machineCandidate: LoopCandidate = {
  id: "systemd:pm-notice.timer",
  name: "pm-notice",
  unit: "pm-notice.timer",
  kind: "script",
  target: "ops",
  schedule: "*-*-* *:00,15,30,45:00",
  origin: "systemd",
  enabled: true,
  result: "success",
  attention: null,
  last_run: null,
  next_run: null,
};

function catalog(loops: LoopRow[], candidates: LoopCandidate[] = []): LoopsList {
  return { loops, candidates, scheduler: "systemd", companion_ready: true };
}

/** Mount exactly as Dashboard's `view: "loops"` branch does: no projectId. */
function mountMachineJobs(invoke: LoopsBackend["invoke"]) {
  return render(<LoopsPage backend={{ invoke } as LoopsBackend} targets={[]} gatewayUrl={undefined} onDashboard={() => {}} />);
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(() => {
  window.localStorage.clear();
  resetLoopsCacheForTest();
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  await act(async () => undefined);
});

describe("Machine-wide Jobs view safety (ported from the retired project Global fold)", () => {
  it("refuses a failed or invalid machine catalog rescan: old rows are cleared and not actionable", async () => {
    vi.useFakeTimers();
    let scan = 0;
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        scan += 1;
        if (scan === 1) return catalog([machineLoop, otherLoop], [machineCandidate]);
        if (scan === 2) throw new Error("machine scan failed on refresh");
        return { loops: "not-a-list", candidates: null };
      }
      return { entries: [] };
    });

    mountMachineJobs(invoke as unknown as LoopsBackend["invoke"]);
    await flush();
    expect(screen.getByText("Global housekeeping")).toBeTruthy();

    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(scan).toBe(2);
    expect(screen.getByRole("alert").textContent).toContain("Could not refresh jobs");
    expect(screen.queryByText("Global housekeeping")).toBeNull();
    expect(screen.queryByRole("button", { name: "Inspect Global housekeeping" })).toBeNull();

    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(scan).toBe(3);
    expect(screen.queryByText("Global housekeeping")).toBeNull();
    expect(screen.queryByText("No jobs yet.")).toBeNull();
  });

  it("single-flights a hung machine catalog scan with zero background polling, and rescans on push after settlement", async () => {
    vi.useFakeTimers();
    let resolveHung!: (value: unknown) => void;
    const hung = new Promise(resolve => { resolveHung = resolve; });
    let scans = 0;
    const invoke = vi.fn((verb: string) => {
      if (verb === "loops_list") {
        scans += 1;
        if (scans === 1) return hung;
        return Promise.resolve(catalog([machineLoop]));
      }
      return Promise.resolve({ entries: [] });
    });

    mountMachineJobs(invoke as unknown as LoopsBackend["invoke"]);
    await flush();
    expect(scans).toBe(1);
    expect(screen.getByText("Reading jobs…")).toBeTruthy();

    // No background polling occurs even after 95 s while hung.
    await act(async () => { await vi.advanceTimersByTimeAsync(95000); });
    expect(scans).toBe(1);

    await act(async () => {
      resolveHung(catalog([machineLoop, otherLoop]));
      await Promise.resolve();
    });
    expect(screen.getByText("Global housekeeping")).toBeTruthy();
    expect(scans).toBe(1);

    // After settlement, a pushed loops_changed notification starts one fresh scan.
    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(scans).toBe(2);
  });

  it("dismisses an open delete confirmation and never dispatches loops_delete once the job leaves the machine catalog", async () => {
    vi.useFakeTimers();
    let scan = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        scan += 1;
        return scan === 1 ? catalog([machineLoop, otherLoop]) : catalog([otherLoop]);
      }
      if (verb === "loops_history") return { entries: [] };
      return { id: args?.loopId ?? "ok" };
    });

    mountMachineJobs(invoke as unknown as LoopsBackend["invoke"]);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Inspect Global housekeeping" }));
    const inspector = screen.getByRole("region", { name: "Inspect Global housekeeping" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Delete Global housekeeping" }));
    const dialog = screen.getByRole("dialog", { name: "Delete this job?" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Delete job" });

    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(scan).toBe(2);
    expect(screen.queryByRole("dialog", { name: "Delete this job?" })).toBeNull();
    fireEvent.click(confirmBtn);
    await flush();
    expect(invoke.mock.calls.filter(([verb]) => verb === "loops_delete")).toHaveLength(0);
    expect(screen.getByText("Lens branch check")).toBeTruthy();
  });

  it("dismisses an open delete confirmation and never dispatches loops_delete when a machine scan fails", async () => {
    vi.useFakeTimers();
    let scan = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        scan += 1;
        if (scan === 1 || scan === 3) return catalog([machineLoop, otherLoop]);
        throw new Error("machine scan failed");
      }
      if (verb === "loops_history") return { entries: [] };
      return { id: args?.loopId ?? "ok" };
    });

    mountMachineJobs(invoke as unknown as LoopsBackend["invoke"]);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Inspect Global housekeeping" }));
    const inspector = screen.getByRole("region", { name: "Inspect Global housekeeping" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Delete Global housekeeping" }));
    const dialog = screen.getByRole("dialog", { name: "Delete this job?" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Delete job" });

    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(scan).toBe(2);
    expect(screen.queryByRole("dialog", { name: "Delete this job?" })).toBeNull();
    fireEvent.click(confirmBtn);
    await flush();
    expect(invoke.mock.calls.filter(([verb]) => verb === "loops_delete")).toHaveLength(0);

    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(scan).toBe(3);
    expect(screen.queryByRole("dialog", { name: "Delete this job?" })).toBeNull();
    expect(invoke.mock.calls.filter(([verb]) => verb === "loops_delete")).toHaveLength(0);
  });

  it("dismisses an open edit dialog and never dispatches loops_save once the job leaves the machine catalog, keeping New job open", async () => {
    vi.useFakeTimers();
    let scan = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        scan += 1;
        return scan === 1 ? catalog([machineLoop, otherLoop]) : catalog([otherLoop]);
      }
      if (verb === "loops_history") return { entries: [] };
      return { id: args?.loopId ?? "ok" };
    });

    mountMachineJobs(invoke as unknown as LoopsBackend["invoke"]);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Inspect Global housekeeping" }));
    const inspector = screen.getByRole("region", { name: "Inspect Global housekeeping" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
    const saveBtn = within(screen.getByRole("form", { name: "Edit job" })).getByRole("button", { name: "Save changes" });

    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.queryByRole("form", { name: "Edit job" })).toBeNull();
    fireEvent.click(saveBtn);
    await flush();
    expect(invoke.mock.calls.filter(([verb]) => verb === "loops_save")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "New job" }));
    expect(screen.getByRole("form", { name: "New job" })).toBeTruthy();
    await act(async () => { notifyLoopsChanged(); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("form", { name: "New job" })).toBeTruthy();
  });

  it("still deletes and edits a job that is present in the current machine catalog", async () => {
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") return catalog([machineLoop, otherLoop]);
      if (verb === "loops_history") return { entries: [] };
      return { id: args?.loopId ?? "ok" };
    });

    mountMachineJobs(invoke as unknown as LoopsBackend["invoke"]);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect Global housekeeping" }));
    const inspector = screen.getByRole("region", { name: "Inspect Global housekeeping" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
    const editForm = within(screen.getByRole("form", { name: "Edit job" }));
    fireEvent.change(editForm.getByLabelText("Name"), { target: { value: "Global housekeeping v2" } });
    fireEvent.click(editForm.getByRole("button", { name: "Save changes" }));
    await flush();
    expect(invoke).toHaveBeenCalledWith("loops_save", expect.objectContaining({ loopId: machineLoop.id }));

    fireEvent.click(within(await screen.findByRole("region", { name: "Inspect Global housekeeping" })).getByRole("button", { name: "Delete Global housekeeping" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Delete this job?" })).getByRole("button", { name: "Delete job" }));
    await flush();
    expect(invoke.mock.calls.filter(([verb]) => verb === "loops_delete")).toEqual([["loops_delete", { loopId: machineLoop.id }]]);
  });
});
