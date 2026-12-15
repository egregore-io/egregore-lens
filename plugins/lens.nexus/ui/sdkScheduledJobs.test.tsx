// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { resetLoopsCacheForTest, type LoopCandidate, type LoopRow, type LoopsBackend } from "./loopsApi";

afterEach(() => {
  cleanup();
  resetLoopsCacheForTest();
});

describe("SDK scheduled jobs, real Adopt, single owner identity, failures, and D-106 access", () => {
  it("groups coordinator and agent:coordinator into one owner chip, surfaces failing found unit in Needs attention, and adopts in one click", async () => {
    let adopted = false;
    const candidates: LoopCandidate[] = [
      {
        id: "systemd:triage-review-check-reminder.timer",
        name: "triage-review-check-reminder",
        origin: "systemd",
        kind: "reminder",
        target: "agent:triage",
        unit: "triage-review-check-reminder.timer",
        schedule: "*-*-* *:30:00",
        enabled: true,
        last_run: "2026-12-15T10:30:00Z",
        next_run: "2026-12-15T11:30:00Z",
        result: "success",
        attention: null,
        owner_kind: "agent",
        owner_id: "triage",
      },
      {
        id: "systemd:pm-notice.timer",
        name: "pm-notice",
        origin: "systemd",
        kind: "script",
        target: "triage",
        unit: "pm-notice.timer",
        schedule: "*-*-* *:00,30:00",
        enabled: true,
        last_run: "2026-12-15T10:30:00Z",
        next_run: "2026-12-15T11:00:00Z",
        result: "success",
        attention: null,
        owner_kind: "agent",
        owner_id: "triage",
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

    // One unified Triage chip (count = 2), NOT separate triage + agent:triage chips.
    await screen.findByText("Nightly build");
    const agentGroup = screen.getByRole("group", { name: "Filter by agent" });
    const coordinatorButtons = within(agentGroup).getAllByRole("button", { name: /trisha/i });
    expect(coordinatorButtons).toHaveLength(1);
    expect(coordinatorButtons[0]?.textContent).toContain("2");

    // Failing discovered nightly build surfaces in Needs attention.
    expect(screen.getByRole("button", { name: /Needs attention 1/ })).toBeTruthy();
    expect(screen.getByText("Last run failed")).toBeTruthy();

    // Plain-language schedule labels render cleanly.
    expect(screen.getByText("Every hour at :30")).toBeTruthy();
    expect(screen.getByText("Every 30 minutes")).toBeTruthy();

    // One-click Adopt invokes loops_adopt and transitions row into managed list.
    const adoptBtn = screen.getByRole("button", { name: "Adopt Nightly build" });
    expect(adoptBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(adoptBtn);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("loops_adopt", { loopId: "systemd:nexus-nightly-build.timer" });
    });
    expect(await screen.findByText("Adopted Nightly build into Nexus.")).toBeTruthy();
    expect(await screen.findByRole("switch", { name: "Enable Nightly build" })).toBeTruthy();
  });

  it("disables pause/edit/run/delete controls when can_manage is false and supports D-106 access controls in LoopEditor", async () => {
    const lockedRow: LoopRow = {
      id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      name: "Locked job",
      kind: "reminder",
      target: "agent:triage",
      delivery: "wake",
      schedule: "Every 30 minutes",
      command: "Check board",
      project: null,
      owner_kind: "agent",
      owner_id: "triage",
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

    // Locked job switch and inspector buttons are disabled.
    const toggle = await screen.findByRole("switch", { name: "Enable Locked job" });
    expect(toggle.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Inspect Locked job" }));
    const inspector = await screen.findByRole("complementary", { name: "Inspect Locked job" });
    expect(within(inspector).getByRole("button", { name: "Edit" }).hasAttribute("disabled")).toBe(true);
    expect(within(inspector).getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(true);
    expect(within(inspector).getByRole("button", { name: "Delete Locked job" }).hasAttribute("disabled")).toBe(true);

    // Creating a new job with plain schedule + D-106 privileged/agent access sends allowed_actors.
    fireEvent.click(screen.getByRole("button", { name: "New job" }));
    const dialog = screen.getByRole("dialog", { name: "New job" });
    const form = within(dialog);
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Nightly check" } });
    fireEvent.change(form.getByLabelText("Message"), { target: { value: "Verify nightly build." } });
    fireEvent.change(form.getByLabelText("When"), { target: { value: "Daily at 3:00 AM" } });
    fireEvent.click(form.getByLabelText("Also allow privileged agents"));
    fireEvent.change(form.getByLabelText("Additional agents with access"), { target: { value: "rover, vector" } });
    fireEvent.click(form.getByRole("button", { name: "Create job" }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("loops_save", {
        draft: expect.objectContaining({
          name: "Nightly check",
          schedule: "Daily at 3:00 AM",
          allowed_actors: ["privileged", "rover", "vector"],
        }),
      });
    });
  });

  it("preserves working_dir, adopted_from, and owner metadata when editing an adopted job and matches canonical presets", async () => {
    const adoptedBoard: LoopRow = {
      id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      name: "Editor board",
      kind: "watcher",
      target: "agent:triage",
      delivery: "quiet",
      schedule: null,
      command: "/usr/bin/python3 server.py --port 8794 --target triage",
      project: null,
      owner_kind: "agent",
      owner_id: "triage",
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
    const inspector = await screen.findByRole("complementary", { name: "Inspect Editor board" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
    const form = within(screen.getByRole("dialog", { name: "Edit job" }));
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
          owner_id: "triage",
        }),
      });
    });

    // Editing a job whose schedule was normalized to "Every hour" selects the preset instead of Custom.
    fireEvent.click(screen.getByRole("button", { name: "Inspect Hourly check" }));
    const hourlyInspector = await screen.findByRole("complementary", { name: "Inspect Hourly check" });
    fireEvent.click(within(hourlyInspector).getByRole("button", { name: "Edit" }));
    const hourlyForm = within(screen.getByRole("dialog", { name: "Edit job" }));
    expect((hourlyForm.getByLabelText("When") as HTMLSelectElement).value).toBe("hourly");
    expect(hourlyForm.queryByLabelText("Schedule")).toBeNull();
  });
});
