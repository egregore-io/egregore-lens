// @vitest-environment jsdom
import { ThemeScope } from "@lens/plugin";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import {
  humanEntryMessage,
  humanJobName,
  humanKind,
  humanMadeBy,
  humanResult,
  humanScheduler,
  humanTarget,
  loopSchedule,
  type LoopCandidate,
  type LoopRow,
  type LoopsBackend,
} from "./loopsApi";

afterEach(cleanup);

describe("Jobs and scheduled loops humanization", () => {
  it("maps systemd/fallback results and run log messages to clean human labels", () => {
    expect(humanResult("success")).toBe("Succeeded");
    expect(humanResult("exit-code")).toBe("Failed");
    expect(humanResult("start-limit-hit")).toBe("Paused after repeated failures");
    expect(humanResult("oom-kill")).toBe("Ran out of memory");
    expect(humanResult("listening")).toBe("Listening");
    expect(humanResult("interrupted")).toBe("Interrupted");
    expect(humanResult(null)).toBe("No result");

    expect(humanEntryMessage("Run success.")).toBe("Completed successfully");
    expect(humanEntryMessage("Worker stopped during run.")).toBe("Interrupted when the background scheduler stopped");
    expect(humanKind("reminder")).toBe("Reminder");
    expect(humanKind("script")).toBe("Script");
    expect(humanKind("watcher")).toBe("Watcher");
    expect(humanScheduler("systemd")).toBe("Background service");
    expect(humanScheduler("cron")).toBe("Scheduled task");
    expect(humanScheduler("managed", "in-process")).toBe("Runs while Nexus is running");
    expect(humanMadeBy("Unknown")).toBe("Not recorded");
    expect(humanMadeBy("builder")).toBe("builder");
  });

  it("translates cron, systemd OnCalendar, and OnUnitActiveSec directives into natural cadence", () => {
    expect(loopSchedule(null)).toBe("Always on");
    expect(loopSchedule("*/5 * * * *")).toBe("Every 5 minutes");
    expect(loopSchedule("0 3 * * *")).toBe("Daily at 03:00");
    expect(loopSchedule("*:0/15:00")).toBe("Every 15 minutes");
    expect(loopSchedule("*-*-* *:0/5:00")).toBe("Every 5 minutes");
    expect(loopSchedule("OnUnitActiveSec=5min")).toBe("Every 5 minutes");
    expect(loopSchedule("OnCalendar=*-*-* 09:30:00")).toBe("Daily at 09:30");
    expect(loopSchedule("Mon *-*-* 09:00:00")).toBe("Mondays at 09:00");
  });

  it("humanizes agent/thread targets and cron/systemd job names", () => {
    const labels = new Map<string, string>([
      ["agent:a_s_123456", "prober"],
      ["thread:ops", "#ops"],
    ]);
    expect(humanTarget("agent:prober", labels).label).toBe("prober");
    expect(humanTarget("agent:a_s_123456", labels).label).toBe("prober");
    expect(humanTarget("thread:ops", labels).label).toBe("#ops");
    expect(humanTarget(null).label).toBe("No agent");

    expect(humanJobName({ name: "nexus-daily-backup.sh", origin: "cron", kind: "script", target: null })).toBe("Daily backup");
    expect(humanJobName({ name: "erp-pr-watch", origin: "systemd", kind: "watcher", target: null })).toBe("ERP PR watch");
    expect(humanJobName({ name: "linkedin-watch", origin: "systemd", kind: "watcher", target: null })).toBe("LinkedIn watch");
    expect(humanJobName({ name: "nexus-board-watcher", origin: "systemd", kind: "watcher", target: "agent:prober" })).toBe("Board");
  });

  it("hides raw unit IDs behind Technical details in LoopInspector, shows human results/schedules/targets, and resolves projectName in LoopEditor", async () => {
    const managedJob: LoopRow = {
      id: "0123456789abcdef0123456789abcdef",
      name: "Board digest",
      kind: "reminder",
      target: "agent:a_s_prober123",
      delivery: "wake",
      schedule: "*/5 * * * *",
      command: "Check open tickets",
      project: "00000000000000000000000000000002",
      origin: "managed",
      scheduler: "systemd",
      unit: "lens-nexus-loop-0123456789abcdef0123456789abcdef.timer",
      enabled: true,
      last_run: "2026-12-15T10:00:00.000Z",
      next_run: "2026-12-15T10:05:00.000Z",
      result: "start-limit-hit",
      attention: null,
      changed_at: "2026-12-15T09:00:00.000Z",
      made_by: "You",
    };
    const cronCandidate: LoopCandidate = {
      id: "cron:abcdef1234567890abcdef12",
      name: "nexus-nightly-sync.sh",
      origin: "cron",
      kind: "script",
      target: "thread:ops",
      unit: null,
      schedule: "0 3 * * *",
      enabled: true,
      last_run: null,
      next_run: null,
      result: "exit-code",
      attention: null,
    };
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "loops_list") {
        return {
          loops: [managedJob],
          candidates: [cronCandidate],
          scheduler: "systemd",
          companion_ready: true,
        };
      }
      if (verb === "loops_history") {
        return {
          entries: [{ at: "2026-12-15T10:00:00.000Z", result: "success", message: "Run success." }],
        };
      }
      return {};
    });

    const targetLabels = new Map([
      ["agent:a_s_prober123", "prober"],
      ["agent:prober", "prober"],
      ["thread:ops", "#ops"],
    ]);

    render(
      <ThemeScope value={{ "data-pc-layout": "compact" }}>
      <LoopsPage
        backend={{ invoke } as LoopsBackend}
        projectId="00000000000000000000000000000002"
        projectName="Lens"
        targets={["agent:prober", "agent:a_s_prober123", "thread:ops"]}
        targetLabels={targetLabels}
        onOpenAllJobs={() => {}}
      />
      </ThemeScope>,
    );

    // Library shows human job titles, natural schedules, humanized status, and clean targets.
    const boardBtn = await screen.findByRole("button", { name: "Inspect Board digest" });
    expect(screen.getByText("Nightly sync")).toBeTruthy();
    expect(within(boardBtn).getByText("On")).toBeTruthy();
    expect(screen.getByText("Every 5 min")).toBeTruthy();
    expect(screen.getByText("Daily at 03:00")).toBeTruthy();
    expect(screen.queryByText("nexus-nightly-sync.sh")).toBeNull();
    expect(screen.queryByText("agent:a_s_prober123")).toBeNull();

    // Target dropdown uses human labels.
    const filter = screen.getByLabelText("Target agent") as HTMLSelectElement;
    const optionTexts = [...filter.options].map(o => o.textContent);
    expect(optionTexts).toContain("prober");
    expect(optionTexts).toContain("#ops");
    expect(optionTexts).not.toContain("agent:a_s_prober123");

    // The job page shows human title, project and kind, human scheduler, human log message, and collapsed Technical details.
    fireEvent.click(boardBtn);
    const inspector = await screen.findByRole("region", { name: "Inspect Board digest" });
    expect(within(inspector).getByText("Lens · Reminder")).toBeTruthy();
    expect(within(inspector).getByText("Nexus")).toBeTruthy();
    expect(await within(inspector).findByText("Completed")).toBeTruthy();
    expect(within(inspector).queryByText("User systemd")).toBeNull();
    const details = inspector.querySelector("details.nxj-tech") as HTMLDetailsElement | null;
    expect(details).toBeTruthy();
    expect(details!.open).toBe(false);
    expect(details!.textContent).toContain("lens-nexus-loop-0123456789abcdef0123456789abcdef.timer");

    // The New job page resolves the project hex ID to projectName in Preview.
    fireEvent.click(within(inspector).getByRole("button", { name: "Jobs" }));
    fireEvent.click(await screen.findByRole("button", { name: /New job/i }));
    const dialog = await screen.findByRole("form", { name: "New job" });
    expect(within(dialog).getByText("Lens")).toBeTruthy();
    expect(within(dialog).queryByText("00000000000000000000000000000002")).toBeNull();
  });
});
