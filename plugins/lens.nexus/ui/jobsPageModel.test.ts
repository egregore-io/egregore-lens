import { describe, expect, it } from "vitest";
import {
  PROJECT_FILTER_ALL,
  PROJECT_FILTER_NONE,
  clockTime,
  parseSchedule24h,
  selectJobsPageModel,
  ticksThatSent,
  type JobBridgeExtras,
  type JobsGroupId,
} from "./jobsPageModel";
import type { LoopCandidate, LoopRow } from "./loopsApi";
import type { SystemIdentity } from "./systemIdentities";

const NOW_MS = Date.parse("2026-06-15T12:00:00Z");

function makeRow(
  overrides: Partial<LoopRow> & Partial<JobBridgeExtras> = {},
): LoopRow & Partial<JobBridgeExtras> {
  return {
    id: "job-1",
    name: "Check inbox",
    kind: "script",
    target: "agent:worker",
    delivery: "wake",
    schedule: "Every 30 minutes",
    command: "python check.py",
    project: "proj-alpha",
    scheduler: "systemd",
    made_by: "operator",
    origin: "managed",
    unit: "check-inbox.timer",
    enabled: true,
    last_run: "2026-06-15T11:30:00Z",
    next_run: "2026-06-15T12:30:00Z",
    result: "success",
    attention: null,
    changed_at: null,
    can_manage: true,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<LoopCandidate> = {}): LoopCandidate {
  return {
    id: "cand-1",
    name: "machine-backup",
    kind: "script",
    target: null,
    schedule: "Daily at 03:00",
    unit: "machine-backup.timer",
    enabled: true,
    last_run: "2026-06-15T03:00:00Z",
    next_run: "2026-06-16T03:00:00Z",
    result: "success",
    attention: null,
    owner_kind: "system",
    owner_id: null,
    origin: "systemd",
    ...overrides,
  };
}

describe("parseSchedule24h", () => {
  it("parses repeating and set-time schedules into deterministic 24-hour ticks", () => {
    const halfHour = parseSchedule24h("Every 30 minutes");
    expect(halfHour.scheduleGroup).toBe("repeating");
    expect(halfHour.runsPerDay).toBe(48);
    expect(halfHour.ticks24h).toHaveLength(48);

    const hourlyAtHalf = parseSchedule24h("*-*-* *:30:00");
    expect(hourlyAtHalf.scheduleGroup).toBe("repeating");
    expect(hourlyAtHalf.runsPerDay).toBe(24);
    expect(hourlyAtHalf.ticks24h[0]).toBeCloseTo(0.5);

    const everyMinute = parseSchedule24h("*-*-* *:*:20");
    expect(everyMinute.scheduleGroup).toBe("repeating");
    expect(everyMinute.runsPerDay).toBe(1440);

    const daily = parseSchedule24h("Daily at 9:00 AM");
    expect(daily.scheduleGroup).toBe("set-time");
    expect(daily.runsPerDay).toBe(1);
    expect(daily.ticks24h).toEqual([9]);

    const cronDaily = parseSchedule24h("15 18 * * *");
    expect(cronDaily.scheduleGroup).toBe("set-time");
    expect(cronDaily.ticks24h).toEqual([18.25]);

    const watcher = parseSchedule24h(null);
    expect(watcher.scheduleGroup).toBe("subscribed");
    expect(watcher.runsPerDay).toBe(0);
    expect(watcher.ticks24h).toEqual([]);
  });
});

describe("ticksThatSent", () => {
  const at = (hour: number, minute = 0, second = 0) => new Date(2026, 5, 15, hour, minute, second).toISOString();

  it("marks the run a message came from, and no other", () => {
    expect([...ticksThatSent([0, 6, 12, 18], [at(6, 0, 4), at(6, 20), at(19)])]).toEqual([1, 3]);
    expect(ticksThatSent([0, 6, 12, 18], []).size).toBe(0);
    expect(ticksThatSent([], [at(6)]).size).toBe(0);
    expect(ticksThatSent([6], ["no time"]).size).toBe(0);
  });

  it("gives a message before the first run of the day to the last run", () => {
    expect([...ticksThatSent([18, 9], [at(1)])]).toEqual([0]);
  });
});

describe("selectJobsPageModel", () => {
  it("computes overlapping category counts, project options, and honest absence of unreported fields", () => {
    const loops = [
      makeRow({
        id: "watch-mail",
        name: "Mail watcher",
        kind: "watcher",
        schedule: null,
        target: "agent:agt_raw1234",
        project: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      }),
      makeRow({
        id: "cond-sched",
        name: "Build queue check",
        kind: "script",
        schedule: "Every 15 minutes",
        condition: "a build waited longer than 30 minutes",
        project: "proj-alpha",
        next_run: "2026-06-15T12:15:00Z",
      }),
      makeRow({
        id: "paused-rem",
        name: "Weekly review",
        kind: "reminder",
        schedule: "Mondays at 18:00",
        enabled: false,
        project: null,
        target: "agent:reviewer",
      }),
    ];

    const model = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      targetLabels: new Map([["agent:agt_raw1234", "assistant"]]),
      projectLabels: new Map([["proj-alpha", "Alpha"]]),
      category: "all",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: null,
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });

    // Overlapping categories: cond-sched is in both Conditional and Scheduled
    expect(model.categories).toEqual([
      { id: "all", label: "All", count: 3 },
      { id: "conditional", label: "Conditional", count: 1 },
      { id: "scheduled", label: "Scheduled", count: 2 },
      { id: "subscribed", label: "Subscribed", count: 1 },
      { id: "scripts", label: "Scripts", count: 0 },
    ]);

    // Never leaks raw agent IDs or raw 32-char hex project IDs
    const watcherItem = model.allItems.find((item) => item.id === "watch-mail")!;
    expect(watcherItem.targetLabel).toBe("assistant");
    expect(watcherItem.projectLabel).toBe("Project 1");
    expect(watcherItem.condition).toBeNull();
    expect(watcherItem.pushedCount).toBeNull();
    expect(watcherItem.looksCount).toBeNull();

    // Without message counts the header names the time of the next run, which stays true while it stands there
    expect(model.headerSummary).toBe(`2 on, the next at ${clockTime("2026-06-15T12:15:00Z", NOW_MS)}`);

    // Project filter narrows counts cleanly
    const filtered = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      projectLabels: new Map([["proj-alpha", "Alpha"]]),
      category: "all",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_NONE,
      searchQuery: "",
      selectedJobId: null,
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });
    expect(filtered.matchedItems.map((item) => item.id)).toEqual(["paused-rem"]);
    expect(filtered.selectedProjectLabel).toBe("No project");
  });

  it("switches to All list while searching and folds large groups over twelve rows", () => {
    const loops = Array.from({ length: 15 }, (_, index) =>
      makeRow({
        id: `sched-${index}`,
        name: `Scheduled job ${index}`,
        schedule: "Every hour",
        next_run: new Date(NOW_MS + (index + 1) * 60_000).toISOString(),
      }),
    );

    const folded = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      category: "all",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: null,
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });

    expect(folded.listGroups).toHaveLength(1);
    expect(folded.listGroups[0]!.id).toBe("scheduled");
    expect(folded.listGroups[0]!.visibleItems).toHaveLength(8);
    expect(folded.listGroups[0]!.hiddenCount).toBe(7);

    const expanded = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      category: "all",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: null,
      expandedGroups: new Set<JobsGroupId>(["scheduled"]),
      nowMs: NOW_MS,
    });
    expect(expanded.listGroups[0]!.visibleItems).toHaveLength(15);
    expect(expanded.listGroups[0]!.hiddenCount).toBe(0);

    // Typing a query while on Scheduled picture auto-switches to All list
    const searching = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      category: "scheduled",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "job 14",
      selectedJobId: null,
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });
    expect(searching.isSearching).toBe(true);
    expect(searching.effectiveCategory).toBe("all");
    expect(searching.effectiveViewMode).toBe("list");
    expect(searching.showViewToggle).toBe(false);
    expect(searching.matchedItems.map((item) => item.id)).toEqual(["sched-14"]);
  });

  it("caps scheduled clock rings, guarantees selected job, and computes outer band density", () => {
    const loops = Array.from({ length: 14 }, (_, index) =>
      makeRow({
        id: `ring-${index}`,
        name: `Timer ${index}`,
        schedule: index % 2 === 0 ? "Every hour" : `Daily at ${String(index % 24).padStart(2, "0")}:00`,
        next_run: new Date(NOW_MS + (index + 1) * 300_000).toISOString(),
      }),
    );

    const wide = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      category: "scheduled",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: "ring-13",
      expandedGroups: new Set<JobsGroupId>(),
      narrow: false,
      nowMs: NOW_MS,
    });

    expect(wide.scheduledClock.rings).toHaveLength(7);
    expect(wide.scheduledClock.overflowCount).toBe(7);
    expect(wide.scheduledClock.rings.some((ring) => ring.job.id === "ring-13")).toBe(true);
    expect(wide.scheduledClock.outerBandDensity).toHaveLength(48);
    expect(wide.scheduledClock.outerBandDensity.some((count) => count > 0)).toBe(true);

    const narrow = selectJobsPageModel({
      loops,
      candidates: [],
      identities: [],
      companionReady: true,
      scheduler: "systemd",
      category: "scheduled",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: "ring-13",
      expandedGroups: new Set<JobsGroupId>(),
      narrow: true,
      nowMs: NOW_MS,
    });
    expect(narrow.scheduledClock.rings).toHaveLength(5);
    expect(narrow.scheduledClock.overflowCount).toBe(9);
  });

  it("computes subscribed wires, offline restrictions, adoptable candidates, and script identity attention", () => {
    const revokedIdentity: SystemIdentity = {
      agentId: null,
      name: "machine-backup",
      owner: "operator",
      state: "revoked",
      fingerprint: { path: "/opt/backup.sh", sha256: "abcdef123456" },
      lastSeenAt: NOW_MS - 60_000,
      createdAt: NOW_MS - 3_600_000,
    };
    const orphanIdentity: SystemIdentity = {
      agentId: null,
      name: "legacy-sync",
      owner: "operator",
      state: "active",
      fingerprint: null,
      lastSeenAt: null,
      createdAt: NOW_MS - 3_600_000,
    };

    const model = selectJobsPageModel({
      loops: [
        makeRow({
          id: "sub-1",
          name: "Inbox stream",
          kind: "watcher",
          schedule: null,
          scheduler: "in-process",
          target: "agent:worker",
        }),
        makeRow({
          id: "sub-2",
          name: "Silent log watch",
          kind: "watcher",
          schedule: null,
          scheduler: "in-process",
          target: null,
          source_label: "Log",
        }),
      ],
      candidates: [makeCandidate()],
      identities: [revokedIdentity, orphanIdentity],
      companionReady: false,
      scheduler: "in-process",
      category: "subscribed",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: "sub-1",
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });

    expect(model.offline).toBe(true);
    expect(model.selectedDetail?.canRun).toBe(false);
    expect(model.subscribedWires.jobs).toHaveLength(2);
    expect(model.subscribedWires.recipients).toHaveLength(1);
    expect(model.subscribedWires.recipients[0]!.label).toBe("worker");
    expect(model.subscribedWires.hasLogOnly).toBe(true);
    expect(model.unattachedIdentities.map((id) => id.name)).toEqual(["legacy-sync"]);

    // Candidate carries revoked identity attention and canAdopt
    const candidateView = selectJobsPageModel({
      loops: [],
      candidates: [makeCandidate()],
      identities: [revokedIdentity],
      companionReady: true,
      scheduler: "systemd",
      category: "all",
      viewMode: "list",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId: "cand-1",
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });
    expect(candidateView.selectedJob?.needsLook).toBe(true);
    expect(candidateView.selectedJob?.statusLabel).toBe("Revoked");
    expect(candidateView.selectedDetail?.canAdopt).toBe(true);
    expect(candidateView.selectedDetail?.canEdit).toBe(false);
  });

  function viewOf(candidates: LoopCandidate[], loops: LoopRow[] = [], selectedJobId: string | null = null) {
    return selectJobsPageModel({
      loops,
      candidates,
      identities: [],
      companionReady: false,
      scheduler: "in-process",
      category: "subscribed",
      viewMode: "picture",
      projectFilter: PROJECT_FILTER_ALL,
      searchQuery: "",
      selectedJobId,
      expandedGroups: new Set<JobsGroupId>(),
      nowMs: NOW_MS,
    });
  }
  const watcher = (id: string, target: string | null, facts: Partial<LoopCandidate> = {}) =>
    makeCandidate({ id, name: id, kind: "watcher", schedule: null, target, ...facts });

  it("keeps the rows of a recipient together so that no wire crosses", () => {
    const { subscribedWires: wires, selectedJob } = viewOf([
      watcher("a", null, { tells: "nobody", listens: true }),
      watcher("b", "agent:first", { pushed_24h: 9 }),
      watcher("c", "agent:second", { pushed_24h: 5 }),
      watcher("d", "agent:first", { pushed_24h: 1 }),
      watcher("e", null, { tells: "unknown", listens: true }),
      watcher("f", "agent:second"),
    ]);
    expect(selectedJob?.id).toBe("b");
    expect(wires.jobs.map((job) => job.id)).toEqual(["b", "d", "c", "f", "e", "a"]);
    expect(wires.recipients.map((r) => [r.label, r.pushedCount, r.jobCount])).toEqual([
      ["first", 10, 2],
      ["second", null, 2],
    ]);
    expect([wires.hasUnknown, wires.hasLogOnly]).toEqual([true, true]);
  });

  it("says what a job did only as far as it is known", () => {
    const said = (job: LoopCandidate) =>
      viewOf([job], [], job.id).selectedDetail?.said?.map((part) => part.text).join("") ?? null;
    expect(said(watcher("a", "agent:x", { source_label: "Mail", pushed_24h: 3 }))).toBe(
      "It is subscribed to Mail and has had something to say 3 times since yesterday.",
    );
    expect(said(watcher("a", "agent:x", { pushed_24h: 0 }))).toBe(
      "It has had nothing to say since yesterday.",
    );
    expect(said(watcher("a", "agent:x", { last_run: null }))).toBeNull();
    expect(said(watcher("a", "agent:x"))).toBe(
      `It has been running since ${clockTime("2026-06-15T03:00:00Z", NOW_MS)}.`,
    );
  });

  it("puts every job in one group and a condition on top", () => {
    const model = viewOf([
      watcher("listener", "agent:x", { listens: true, condition: "it matters" }),
      watcher("server", "agent:x", { listens: false, running: true, since: "2026-06-15T03:00:00Z" }),
      watcher("queue", null, { running: false, since: null }),
      makeCandidate({ id: "timer" }),
    ]);
    const counts = Object.fromEntries(model.categories.map((c) => [c.id, c.count]));
    expect(counts).toEqual({ all: 4, conditional: 1, scheduled: 1, subscribed: 1, scripts: 2 });
    expect(model.categories.map((c) => c.label)).toEqual([
      "All", "Conditional", "Scheduled", "Subscribed", "Scripts",
    ]);
    expect(model.allItems.find((job) => job.id === "server")!.runningLabel).toBe(
      `Running since ${clockTime("2026-06-15T03:00:00Z", NOW_MS)}`,
    );
    expect(model.allItems.find((job) => job.id === "queue")!.runningLabel).toBe("Stopped");
  });

  it("draws only the steps a job declares", () => {
    const steps = (facts: Partial<LoopCandidate>) =>
      viewOf([watcher("a", "agent:x", facts)], [], "a").selectedDetail!.steps.map((s) => `${s.label}: ${s.text}`);
    expect(steps({})).toEqual(["Then: tells x"]);
    expect(steps({ source_label: "Mail", condition: "it needs an answer" })).toEqual([
      "Subscribed to: Mail",
      "Only if: it needs an answer",
      "Then: tells x",
    ]);
  });

  it("says whenever nothing here would run a job", () => {
    const own = makeRow({ scheduler: "in-process" });
    expect(viewOf([watcher("a", null)]).offline).toBe(true);
    expect(viewOf([], [{ ...own, enabled: false }]).offline).toBe(true);
    expect(viewOf([], [own]).offline).toBe(true);
    expect(viewOf([watcher("a", "agent:x")], [], "a").selectedDetail!.canAdopt).toBe(false);
  });

  it("chooses the icon by the source, else by the job's own words", () => {
    const glyphs = viewOf([
      watcher("a", null, { source_label: "GitHub", description: "Reads mail." }),
      watcher("b", null, { description: "LinkedIn message watcher." }),
      watcher("c", null, { description: "Gmail watcher." }),
      watcher("d", null, { description: "Watches the queue." }),
    ]).allItems.map((job) => job.glyph);
    expect(glyphs).toEqual(["code", "web", "mail", "script"]);
  });

  it("reads a step of several hours", () => {
    const parsed = parseSchedule24h("*-*-* 00/6:15:00");
    expect(parsed.ticks24h).toEqual([0.25, 6.25, 12.25, 18.25]);
    expect(viewOf([makeCandidate({ schedule: "*-*-* 00/6:15:00" })]).allItems[0]!.whenLabel).toBe(
      "Every 6 hours at :15",
    );
  });
});
