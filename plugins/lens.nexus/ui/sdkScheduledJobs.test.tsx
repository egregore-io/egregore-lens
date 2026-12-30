// @vitest-environment jsdom
import { ThemeScope } from "@lens/plugin";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { resetLoopsCacheForTest, type LoopCandidate, type LoopRow, type LoopsBackend } from "./loopsApi";

afterEach(() => {
  cleanup();
  resetLoopsCacheForTest();
});

describe("SDK scheduled jobs, real Adopt, single owner identity, failures, and D-106 access", () => {
  it("lists found jobs read only with the failing unit flagged, and reviews on the Adopt page before adoption", async () => {
    let adopted = false;
    const candidates: LoopCandidate[] = [
      {
        id: "systemd:planner-review-check-reminder.timer",
        name: "planner-review-check-reminder",
        origin: "systemd",
        kind: "reminder",
        target: "agent:planner",
        unit: "planner-review-check-reminder.timer",
        schedule: "*-*-* *:30:00",
        enabled: true,
        last_run: "2026-12-15T10:30:00Z",
        next_run: "2026-12-15T11:30:00Z",
        result: "success",
        attention: null,
        owner_kind: "agent",
        owner_id: "planner",
      },
      {
        id: "systemd:pm-notice.timer",
        name: "pm-notice",
        origin: "systemd",
        kind: "script",
        target: "planner",
        unit: "pm-notice.timer",
        schedule: "*-*-* *:00,30:00",
        enabled: true,
        last_run: "2026-12-15T10:30:00Z",
        next_run: "2026-12-15T11:00:00Z",
        result: "success",
        attention: null,
        owner_kind: "agent",
        owner_id: "planner",
      },
      {
        id: "systemd:nexus-nightly-build.timer",
        name: "nexus-nightly-build",
        origin: "systemd",
        kind: "script",
        target: null,
        unit: "nexus-nightly-build.timer",
        schedule: "*-*-* 03:00:00",
        enabled: true,
        last_run: "2026-12-15T03:00:00Z",
        next_run: "2026-12-16T03:00:00Z",
        result: "failed",
        attention: "Last run failed",
        owner_kind: "system",
        owner_id: "system",
      },
    ];
    const adoptedRow: LoopRow = {
      id: "0123456789abcdef0123456789abcdef",
      name: "Nightly build",
      kind: "script",
      target: null,
      delivery: "quiet",
      schedule: "Daily at 3:00 AM",
      command: "~/.nexus/ops/nexus-nightly-build",
      project: null,
      owner_kind: "system",
      owner_id: "system",
      allowed_actors: [],
      adopted_from: "systemd:nexus-nightly-build.timer",
      origin: "managed",
      scheduler: "in-process",
      unit: null,
      enabled: true,
      last_run: null,
      next_run: "2026-12-16T03:00:00Z",
      result: null,
      attention: null,
      made_by: "You",
      changed_at: "2026-12-15T11:00:00Z",
      can_manage: true,
    };

    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        return {
          scheduler: "in-process",
          companion_ready: true,
          loops: adopted ? [adoptedRow] : [],
          candidates: adopted ? candidates.slice(0, 2) : candidates,
        };
      }
      if (verb === "loops_adopt") {
        adopted = true;
        return { id: adoptedRow.id, adopted_from: args?.loopId };
      }
      if (verb === "loops_history") return { entries: [] };
      return {};
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} />);

    // Found jobs list read only, with plain-language schedules and the failing unit flagged.
    await screen.findByText("Nightly build");
    expect(screen.getByText("Every hour at :30 · Read only")).toBeTruthy();
    expect(screen.getByText("Every 30 min · Read only")).toBeTruthy();
    expect(screen.getByText("Daily at 03:00 · Read only · Last run failed")).toBeTruthy();

    // Adopt opens the review page first; only Adopt job calls loops_adopt.
    const adoptBtn = screen.getByRole("button", { name: "Adopt Nightly build" });
    expect(adoptBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(adoptBtn);
    expect(invoke.mock.calls.some(([verb]) => verb === "loops_adopt")).toBe(false);
    const review = within(screen.getByRole("region", { name: "Adopt into Nexus" }));
    expect(review.getByText("Nightly build · Found on this machine")).toBeTruthy();
    expect(review.getByText("Script")).toBeTruthy();
    expect(review.getByText("This machine")).toBeTruthy();
    const owner = review.getByLabelText("Owner") as HTMLSelectElement;
    expect(owner.disabled).toBe(false);
    expect(owner.selectedOptions[0]?.textContent).toBe("System");
    fireEvent.click(review.getByRole("button", { name: "Adopt job" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("loops_adopt", { loopId: "systemd:nexus-nightly-build.timer" });
    });
    expect(await screen.findByText("Adopted Nightly build into Nexus.")).toBeTruthy();
    const global = (await screen.findByRole("heading", { name: "Global" })).closest("section")!;
    expect(within(global).getByRole("button", { name: "Inspect Nightly build" })).toBeTruthy();
  });

  it("lists a bare agent name and its agent: id as one target agent", async () => {
    const candidates: LoopCandidate[] = ["planner", "agent:planner"].map((target, index) => ({
      id: `systemd:job-${index}.timer`, name: `job-${index}`, origin: "systemd", kind: "reminder", target,
      unit: `job-${index}.timer`, schedule: "hourly", enabled: true, last_run: null, next_run: null, result: null, attention: null,
    }));
    const invoke = vi.fn(async () => ({ scheduler: "systemd", companion_ready: true, loops: [], candidates }));
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" onOpenAllJobs={vi.fn()} /></ThemeScope>);
    const select = await screen.findByRole("combobox", { name: "Target agent" });
    expect(within(select).getAllByRole("option", { name: /planner/i })).toHaveLength(1);
    fireEvent.change(select, { target: { value: (within(select).getByRole("option", { name: "planner" }) as HTMLOptionElement).value } });
    expect(within(screen.getByRole("list", { name: "Project jobs" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("disables pause/edit/run/delete controls when can_manage is false and supports D-106 access controls in LoopEditor", async () => {
    const lockedRow: LoopRow = {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Locked job",
      kind: "reminder",
      target: "agent:planner",
      delivery: "wake",
      schedule: "Every 30 minutes",
      command: "Check board",
      project: null,
      owner_kind: "agent",
      owner_id: "planner",
      allowed_actors: [],
      origin: "managed",
      scheduler: "in-process",
      unit: null,
      enabled: true,
      last_run: null,
      next_run: null,
      result: null,
      attention: null,
      made_by: "You",
      changed_at: null,
      can_manage: false,
    };

    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return { scheduler: "in-process", companion_ready: true, loops: [lockedRow], candidates: [] };
      }
      if (verb === "loops_history") return { entries: [] };
      return { id: "new-id" };
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} />);

    // Every control on the locked job's page is disabled.
    fireEvent.click(await screen.findByRole("button", { name: "Inspect Locked job" }));
    const inspector = await screen.findByRole("region", { name: "Inspect Locked job" });
    // The machine-wide list switches a job from its row (scripts design).
    expect(screen.getByRole("switch", { name: "Enable Locked job" }).hasAttribute("disabled")).toBe(true);
    expect(within(inspector).getByRole("button", { name: "Edit" }).hasAttribute("disabled")).toBe(true);
    expect(within(inspector).getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(true);
    expect(within(inspector).getByRole("button", { name: "Delete Locked job" }).hasAttribute("disabled")).toBe(true);

    // Creating a new job with plain schedule + D-106 privileged/agent access sends allowed_actors.
    fireEvent.click(within(inspector).getByRole("button", { name: "Close inspector" }));
    fireEvent.click(await screen.findByRole("button", { name: "New job" }));
    const form = within(screen.getByRole("form", { name: "New job" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Nightly check" } });
    fireEvent.change(form.getByLabelText("Message"), { target: { value: "Verify nightly build." } });
    fireEvent.change(form.getByLabelText("When"), { target: { value: "Daily at 3:00 AM" } });
    fireEvent.click(form.getByLabelText("Allow privileged agents"));
    fireEvent.change(form.getByLabelText("Additional agents"), { target: { value: "scout, prober" } });
    fireEvent.click(form.getByRole("button", { name: "Create job" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("loops_save", {
        draft: expect.objectContaining({
          name: "Nightly check",
          schedule: "Daily at 3:00 AM",
          allowed_actors: ["privileged", "scout", "prober"],
        }),
      });
    });
  });

  it("preserves working_dir, adopted_from, and owner metadata when editing an adopted job and matches canonical presets", async () => {
    const adoptedBoard: LoopRow = {
      id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      name: "Editor board",
      kind: "watcher",
      target: "agent:planner",
      delivery: "quiet",
      schedule: null,
      command: "/usr/bin/python3 server.py --port 8794 --target planner",
      project: null,
      owner_kind: "agent",
      owner_id: "planner",
      allowed_actors: [],
      working_dir: "/tmp/editor-board",
      adopted_from: "systemd:lens-editor-board.service",
      origin: "managed",
      scheduler: "in-process",
      unit: null,
      enabled: true,
      last_run: null,
      next_run: null,
      result: "listening",
      attention: null,
      made_by: "You",
      changed_at: null,
      can_manage: true,
    };
    const hourlyJob: LoopRow = {
      ...adoptedBoard,
      id: "cccccccccccccccccccccccccccccccc",
      name: "Hourly check",
      kind: "reminder",
      schedule: "Every hour",
      command: "Check status",
      working_dir: null,
      adopted_from: null,
    };
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return { scheduler: "in-process", companion_ready: true, loops: [adoptedBoard, hourlyJob], candidates: [] };
      }
      if (verb === "loops_history") return { entries: [] };
      return { id: adoptedBoard.id };
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect Editor board" }));
    const inspector = await screen.findByRole("region", { name: "Inspect Editor board" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
    const form = within(screen.getByRole("form", { name: "Edit job" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Editor board updated" } });
    fireEvent.click(form.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("loops_save", {
        loopId: adoptedBoard.id,
        draft: expect.objectContaining({
          name: "Editor board updated",
          working_dir: "/tmp/editor-board",
          adopted_from: "systemd:lens-editor-board.service",
          owner_kind: "agent",
          owner_id: "planner",
        }),
      });
    });

    // Editing a job whose schedule was normalized to "Every hour" selects the preset instead of Custom.
    fireEvent.click(within(await screen.findByRole("region", { name: "Inspect Editor board" })).getByRole("button", { name: "Close inspector" }));
    fireEvent.click(await screen.findByRole("button", { name: "Inspect Hourly check" }));
    const hourlyInspector = await screen.findByRole("region", { name: "Inspect Hourly check" });
    fireEvent.click(within(hourlyInspector).getByRole("button", { name: "Edit" }));
    const hourlyForm = within(screen.getByRole("form", { name: "Edit job" }));
    expect((hourlyForm.getByLabelText("When") as HTMLSelectElement).value).toBe("hourly");
    expect(hourlyForm.queryByLabelText("Schedule")).toBeNull();
  });
});
