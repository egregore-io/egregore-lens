// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { classifyJobNotice, noticeHeadline, summarizeStructuredNotice } from "./jobNotice";
import { parseInjectedSystemNotice } from "./injectedSystemNotice";
import { SystemNoticeTurn } from "./harnessNotice";
import { LaneInbox, useLaneInboxState } from "./LaneInboxPanel";
import type { InboxItem, InboxReads } from "./laneInbox";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

const chatPlane = createChatPlaneContract();
const T0 = new Date(2026, 11, 18, 14, 0).getTime();

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Job notification classification and structured JSON summary", () => {
  it("classifies watchers, routines, reminders, and generic notices distinctly", () => {
    expect(classifyJobNotice("builder-watch")).toMatchObject({ kind: "watcher", badgeLabel: "Watcher", isJobSource: true });
    expect(classifyJobNotice("pr-watch")).toMatchObject({ kind: "watcher", badgeLabel: "Watcher", isJobSource: true });
    expect(classifyJobNotice("pm-notice")).toMatchObject({ kind: "routine", badgeLabel: "Routine", isJobSource: true });
    expect(classifyJobNotice("mockup-comments")).toMatchObject({ kind: "routine", badgeLabel: "Routine", isJobSource: true });
    expect(classifyJobNotice("stale-check-reminder")).toMatchObject({ kind: "reminder", badgeLabel: "Reminder", isJobSource: true });
    expect(classifyJobNotice("nexus", "Delivery failed")).toMatchObject({ kind: "notice", badgeLabel: "Notice", isJobSource: false });
  });

  it("summarizes structured JSON payloads into a readable one-line title instead of raw JSON", () => {
    const raw = JSON.stringify({
      type: "pm_notice",
      window: "15m",
      counts: { status_changes: 3, verdicts: 2, unowned: 1, stale: 0 },
    });
    const parsed = summarizeStructuredNotice(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.summary).toBe("3 status changes · 2 verdicts · 1 unowned");
    expect(parsed!.summary).not.toContain("{");
    expect(noticeHeadline(raw, "pm-notice")).toBe("3 status changes · 2 verdicts · 1 unowned");

    const withTitle = JSON.stringify({ summary: "Board digest", blocked: 2, ready: 4 });
    expect(noticeHeadline(withTitle, "pm-notice")).toBe("Board digest — 2 blocked · 4 ready");
  });

  it("never renders builder-watch alerts or watcher/reminder notices as operator user bubbles", () => {
    const buildboxAlert =
      "Build box alert (builder-watch):\n- /work is 83% full on builder-1\nLog: /home/localuser/Builds/logs/builder-watch.log";
    const parsed = parseInjectedSystemNotice(buildboxAlert);
    expect(parsed).not.toBeNull();
    expect(parsed!.sender).toBe("builder-watch");
    expect(parsed!.kind).toBe("system");
    expect(parsed!.jobKind).toBe("watcher");

    const reminder = "Reminder (active build): T-1698 — continue the item or send it to review";
    const parsedRem = parseInjectedSystemNotice(reminder);
    expect(parsedRem).not.toBeNull();
    expect(parsedRem!.jobKind).toBe("reminder");

    const makeRow = (key: string, body: string): NexusConversationRow => ({
      key,
      author: "Principal",
      authorKind: "human",
      mine: true,
      presence: null,
      currentWork: null,
      body,
      when: T0,
      sessionId: "s_coordinator",
      tool: null,
    });

    const rows = buildNexusChatContract({
      chatPlane,
      mode: "session",
      target: "coordinator",
      operatorName: "Principal",
      rows: [
        makeRow("r1", buildboxAlert),
        makeRow("r2", reminder),
        makeRow("r3", 'pm-notice: {"status_changes":3,"verdicts":2,"unowned":1}'),
        makeRow("r4", "Please check builder-watch later"),
      ],
      inFlight: false,
      onSubmit: async () => {},
    }).core.transcript.rows;

    expect(rows).toHaveLength(4);
    for (const idx of [0, 1, 2]) {
      const r = rows[idx]!;
      expect(r.kind).toBe("message");
      if (r.kind !== "message") throw new Error("expected message");
      expect(r.role).toBe("system");
      expect(r.renderKind).toBe("nexus_system_notice");
    }
    // Operator's own prose mentioning builder-watch stays a user bubble.
    const operatorRow = rows[3]!;
    if (operatorRow.kind !== "message") throw new Error("expected message");
    expect(operatorRow.role).toBe("user");
    expect(operatorRow.renderKind).toBeUndefined();
  });

  it("renders a compact notification chip with readable JSON summary in SystemNoticeTurn", () => {
    render(
      <SystemNoticeTurn
        role="system"
        content={'pm-notice: {"status_changes":3,"verdicts":2,"unowned":1}'}
        timestamp={T0}
      />,
    );
    const chip = screen.getByTestId("nexus-system-notice");
    expect(chip.getAttribute("data-job-kind")).toBe("routine");
    expect(chip.textContent).toContain("pm-notice");
    expect(chip.textContent).toContain("3 status changes · 2 verdicts · 1 unowned");
    expect(chip.textContent).not.toContain('{"status_changes"');
  });

  it("renders an attributed system notice tile from metadata when plain prose has no XML or prefix", () => {
    render(
      <SystemNoticeTurn
        role="system"
        content="Check pending pull requests and report any stale branches."
        metadata={{
          systemNoticeSender: "scheduled reminder",
          systemNoticeJobKind: "reminder",
          wakeupSource: "cron:hourly",
        }}
        timestamp={T0}
      />,
    );
    const chip = screen.getByTestId("nexus-system-notice");
    expect(chip.getAttribute("data-job-kind")).toBe("reminder");
    expect(chip.querySelector(".nx-signal-tile")).not.toBeNull();
    expect(chip.querySelector(".nx-signal-tag")?.textContent).toBe("reminder");
    expect(chip.textContent).toContain("scheduled reminder");
    expect(chip.textContent).toContain("Check pending pull requests");

    const toggle = screen.getByRole("button", {
      name: "Sent by reminder scheduled reminder (cron:hourly)",
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(chip.textContent).toContain("cron:hourly");
  });

  it("renders wakeupSource-only metadata as a reminder tile instead of bare markdown", () => {
    render(
      <SystemNoticeTurn
        role="system"
        content="Periodic health check woke the session."
        metadata={{ wakeupSource: "loop:health" }}
        timestamp={T0}
      />,
    );
    const chip = screen.getByTestId("nexus-system-notice");
    expect(chip.getAttribute("data-job-kind")).toBe("reminder");
    expect(chip.querySelector(".nx-signal-tile")).not.toBeNull();
    expect(chip.textContent).toContain("scheduled reminder");
    expect(
      screen.getByRole("button", {
        name: "Sent by reminder scheduled reminder (loop:health)",
      }),
    ).toBeTruthy();
  });

  it("renders agent kind and sender metadata for plain prose notices", () => {
    render(
      <SystemNoticeTurn
        role="system"
        content="Build finished successfully."
        metadata={{
          systemNoticeSender: "notifier",
          systemNoticeKind: "agent",
          systemNoticeJobKind: "agent",
        }}
        timestamp={T0}
      />,
    );
    const chip = screen.getByTestId("nexus-system-notice");
    expect(chip.getAttribute("data-job-kind")).toBe("agent");
    const tile = chip.querySelector(".nx-signal-tile")!;
    expect(tile.getAttribute("data-tone")).toBe("dm");
    expect(chip.querySelector(".nx-signal-tag")?.textContent).toBe("agent");
    expect(chip.textContent).toContain("notifier");
    expect(screen.getByRole("button", { name: "Agent notice from notifier" })).toBeTruthy();
  });
});

describe("LaneInbox job notification chip, readable JSON detail, and Open job action", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const isShell = this.classList.contains("lens-chat-shell-root");
      return {
        x: 0, y: 0, top: 0, left: 0,
        bottom: isShell ? 800 : 0, right: isShell ? 900 : 0,
        width: isShell ? 900 : 0, height: isShell ? 800 : 0,
        toJSON: () => ({}),
      } as DOMRect;
    });
  });

  it("shows Watcher/Routine chips, readable JSON summaries, and opens the job from the inbox", () => {
    const onOpenJob = vi.fn();
    const items: InboxItem[] = [
      {
        id: "n_pm",
        rowKey: "r_pm",
        from: "pm-notice",
        kind: "notification",
        scope: "dm",
        thread: null,
        category: "notification",
        body: JSON.stringify({ status_changes: 4, verdicts: 2, unowned: 1 }),
        when: T0 + 120_000,
        delivery: "delivered",
      },
      {
        id: "n_watch",
        rowKey: "r_watch",
        from: "builder-watch",
        kind: "notification",
        scope: "dm",
        thread: null,
        category: "notification",
        body: "Build box alert (builder-watch): /work is 83% full on builder-1",
        when: T0 + 60_000,
        delivery: "delivered",
      },
    ];
    const reads: InboxReads = { since: T0, read: new Set(), dismissed: new Set() };

    function Harness() {
      const { state, setState } = useLaneInboxState();
      return (
        <div className="lens-chat-shell-root">
          <div className="lens-chat-shell-occlusion-top" />
          <LaneInbox
            owner="coordinator"
            items={items}
            reads={reads}
            state={state}
            setState={setState}
            onRead={vi.fn()}
            onDismiss={vi.fn()}
            onReply={vi.fn()}
            onOpen={vi.fn()}
            onOpenLane={vi.fn()}
            onOpenJob={onOpenJob}
            now={() => T0 + 180_000}
          />
          <div className="lens-chat-shell-bottom-chrome"><div className="lens-chat-shell-bottom-chrome-inner" /></div>
        </div>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /^Inbox/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Notifications/ }));

    const list = screen.getByRole("list");
    expect(list.textContent).toContain("4 status changes · 2 verdicts · 1 unowned");
    expect(list.textContent).not.toContain('{"status_changes"');

    const chips = within(list).getAllByTestId("nexus-inbox-job-chip");
    expect(chips.map((c) => c.textContent)).toEqual(["Routine", "Watcher"]);
    expect(chips[0]!.getAttribute("title")).toBe("Sent by routine pm-notice");
    expect(chips[1]!.getAttribute("title")).toBe("Sent by watcher builder-watch");

    // Detail pane renders structured key/value facts and Open job button.
    const detail = screen.getByTestId("nexus-inbox-detail");
    expect(within(detail).getByTestId("nexus-inbox-structured").textContent).toContain("Status changes");
    fireEvent.click(within(detail).getByRole("button", { name: "Open pm-notice" }));
    expect(onOpenJob).toHaveBeenCalledWith("pm-notice");
  });
});
