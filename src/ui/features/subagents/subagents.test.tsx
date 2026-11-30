// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SubagentListPopover,
  dedupeMachineSubagents,
  formatSubagentElapsed,
  formatSubagentsRunningLabel,
  liveSubagentsOf,
  normalizeNexusSubagents,
} from "./index";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("subagents helpers", () => {
  it("formats singular and plural running labels without waiting/finished suffixes", () => {
    expect(formatSubagentsRunningLabel(0)).toBe("0 subagents running");
    expect(formatSubagentsRunningLabel(1)).toBe("1 subagent running");
    expect(formatSubagentsRunningLabel(2)).toBe("2 subagents running");
    expect(formatSubagentsRunningLabel(7)).toBe("7 subagents running");
  });

  it("formats elapsed durations cleanly and guards future or invalid timestamps", () => {
    const now = 1_700_000_000_000;
    expect(formatSubagentElapsed(now - 12_000, now)).toBe("12s");
    expect(formatSubagentElapsed(now - (3 * 60_000 + 14_000), now)).toBe("3m 14s");
    expect(formatSubagentElapsed(now - (65 * 60_000), now)).toBe("1h 05m");
    expect(formatSubagentElapsed(now + 30_000, now)).toBe("0s");
    expect(formatSubagentElapsed(Number.NaN, now)).toBe("0s");
    expect(formatSubagentElapsed(Number.POSITIVE_INFINITY, now)).toBe("0s");
  });

  it("normalizes camelCase/snake_case timestamps and drops malformed entries safely", () => {
    const normalized = normalizeNexusSubagents([
      {
        id: "sub-1",
        who: "research",
        kind: "claude_subagent",
        task: "Inspect bridge",
        started_at: "2026-11-29T10:00:00Z",
        model: "claude-sonnet-4-5",
        live: true,
      },
      { id: "", who: "bad-id", startedAt: 1000, live: true },
      { id: "sub-2", who: "bad-live", startedAt: 1000, live: "yes" },
      { id: "sub-3", who: "bad-time", startedAt: "not-a-date", live: true },
      null,
      "invalid",
      {
        id: "sub-4",
        who: "worker",
        startedAt: 1_700_000_000_000,
        live: false,
      },
    ]);

    expect(normalized).toEqual([
      {
        id: "sub-1",
        who: "research",
        kind: "claude_subagent",
        task: "Inspect bridge",
        startedAt: Date.parse("2026-11-29T10:00:00Z"),
        model: "claude-sonnet-4-5",
        live: true,
      },
      {
        id: "sub-4",
        who: "worker",
        startedAt: 1_700_000_000_000,
        live: false,
      },
    ]);
  });

  it("filters live subagents, deduplicates by id, and sorts oldest-first", () => {
    const live = liveSubagentsOf([
      { id: "b", who: "second", startedAt: 2000, live: true },
      { id: "c", who: "done", startedAt: 500, live: false },
      { id: "a", who: "first", startedAt: 1000, live: true },
      { id: "a", who: "dup-first", startedAt: 1500, live: true },
    ]);
    expect(live.map((item) => item.id)).toEqual(["a", "b"]);
    expect(live[0]!.who).toBe("first");
  });

  it("deduplicates machine subagents across multi-project links by agentId/sessionId + subagent id", () => {
    const machine = dedupeMachineSubagents([
      {
        agentId: "a_alpha",
        sessionId: "s_alpha",
        parentAgent: "Alpha",
        subagents: [
          { id: "sub-1", who: "scout", task: "Scan repo", startedAt: 1000, model: "gpt-5", live: true },
        ],
      },
      {
        agentId: "a_alpha",
        sessionId: "s_alpha",
        parentAgent: "Alpha",
        subagents: [
          { id: "sub-1", who: "scout", task: "Scan repo", startedAt: 1000, model: "gpt-5", live: true },
        ],
      },
      {
        agentId: "a_bravo",
        sessionId: "s_bravo",
        parentAgent: "Bravo",
        subagents: [
          { id: "sub-1", who: "tester", task: "Run vitest", startedAt: 2000, live: true },
        ],
      },
    ]);

    expect(machine).toHaveLength(2);
    expect(machine.map((item) => `${item.parentAgent}:${item.who}`)).toEqual([
      "Alpha:scout",
      "Bravo:tester",
    ]);
  });
});

describe("SubagentListPopover", () => {
  it("renders nothing when there are zero live subagents", () => {
    const { container } = render(
      <SubagentListPopover
        items={[{ id: "s1", who: "done", startedAt: Date.now() - 5000, live: false }]}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("opens on click, ticks elapsed every second, and restores focus on Escape", () => {
    vi.useFakeTimers();
    const base = new Date("2026-11-29T10:00:00Z").getTime();
    vi.setSystemTime(base);

    render(
      <SubagentListPopover
        showParentAgent
        items={[
          {
            id: "sub-1",
            parentAgent: "Alpha",
            who: "researcher",
            task: "Audit runtime bridge plumbing across all callers",
            model: "claude-sonnet-4-5",
            startedAt: base - 12_000,
            live: true,
          },
        ]}
        testId="shared-subagents"
      />,
    );

    const trigger = screen.getByTestId("shared-subagents");
    expect(trigger.textContent).toContain("1 subagent running");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("researcher")).toBeTruthy();
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();
    expect(screen.getByText("12s")).toBeTruthy();
    expect(
      screen.getByTitle("Audit runtime bridge plumbing across all callers"),
    ).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText("14s")).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("list")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
