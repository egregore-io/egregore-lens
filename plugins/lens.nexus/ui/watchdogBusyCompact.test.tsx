// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { toChatMessage } from "./chatContract";
import { SessionOutgoingRows } from "./sessionOutgoing";

describe("30s PACT watchdog during compaction or busy turn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("defers failure while compacting or busy, renders neutral waiting label, settles on PACT, and fails once idle", () => {
    let activity: "idle" | "busy" | "compacting" = "compacting";
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const lane = "lane:planner";
    outgoing.begin(lane, {
      clientMessageId: "c1",
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "hello during compact",
      canonical: [],
      isCurrent: () => true,
      activityState: () => activity,
      retry: async () => {},
    });
    outgoing.confirmTier(lane, "c1", "hook");

    // 30s elapses while compacting -> must NOT fail; projects neutral outgoingWaiting="compacting".
    vi.advanceTimersByTime(30_000);
    let projected = outgoing.project(lane, [], "Supervisor");
    expect(projected).toHaveLength(1);
    expect(projected[0]!.outgoingStatus).toBe("sent");
    expect(projected[0]!.outgoingWaiting).toBe("compacting");
    expect(projected[0]!.outgoingReason).toBeUndefined();

    const msgCompacting = toChatMessage(projected[0]!, "dm", "planner");
    render(
      <ChatTurn
        role="user"
        content={msgCompacting.content}
        metadata={msgCompacting.metadata}
      />,
    );
    expect(screen.getByText("Compacting…")).toBeTruthy();
    expect(screen.queryByText(/Not delivered/i)).toBeNull();
    cleanup();

    // Agent transitions from compacting to busy -> another 30s -> still neutral Waiting for agent…
    activity = "busy";
    vi.advanceTimersByTime(30_000);
    projected = outgoing.project(lane, [], "Supervisor");
    expect(projected[0]!.outgoingStatus).toBe("sent");
    expect(projected[0]!.outgoingWaiting).toBe("busy");

    const msgBusy = toChatMessage(projected[0]!, "dm", "planner");
    render(
      <ChatTurn
        role="user"
        content={msgBusy.content}
        metadata={msgBusy.metadata}
      />,
    );
    expect(screen.getByText("Waiting for agent…")).toBeTruthy();
    expect(screen.queryByText(/Not delivered/i)).toBeNull();
    cleanup();

    // Agent goes idle and PACT still never records -> after 30s idle window, flips cleanly to failed.
    activity = "idle";
    vi.advanceTimersByTime(30_000);
    projected = outgoing.project(lane, [], "Supervisor");
    expect(projected[0]!.outgoingStatus).toBe("failed");
    expect(projected[0]!.outgoingWaiting).toBeUndefined();
    expect(projected[0]!.outgoingReason).toBe("Not recorded in agent context after 30s");

    // Late PACT confirmation still heals cleanly to in_context.
    outgoing.confirmRecorded(lane, "c1", "hello during compact");
    projected = outgoing.project(
      lane,
      [
        {
          key: "canon:1",
          clientMessageId: "c1",
          author: "Supervisor",
          authorKind: "human",
          sessionId: "s_planner",
          mine: true,
          when: Date.now(),
          body: "hello during compact",
        },
      ],
      "Supervisor",
    );
    expect(projected[0]!.outgoingStatus).toBe("in_context");
    expect(projected[0]!.outgoingWaiting).toBeUndefined();
  });

  it("clears outgoingWaiting on observe() PACT settle and falls back to failed if activityState throws", () => {
    let shouldThrow = false;
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const lane = "lane:planner";
    outgoing.begin(lane, {
      clientMessageId: "c-obs",
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "observe settle",
      canonical: [],
      isCurrent: () => true,
      activityState: () => {
        if (shouldThrow) throw new Error("stale probe");
        return "compacting";
      },
      retry: async () => {},
    });
    outgoing.confirmTier(lane, "c-obs", "hook");
    vi.advanceTimersByTime(30_000);
    expect(outgoing.project(lane, [], "Supervisor")[0]!.outgoingWaiting).toBe("compacting");

    // Primary live path: observe() settles via pact_recorded event and clears waitingState.
    outgoing.observe({
      getSnapshot: () => ({
        queueCommands: new Map(),
        rows: new Map(),
        turnEndRevision: 0,
        deliveryEvents: new Map([
          [
            "c-obs",
            {
              kind: "pact_recorded",
              tier: "pact",
              state: "in_context",
              sessionId: "s_planner",
              clientMessageId: "c-obs",
              ts: Date.now(),
            },
          ],
        ]),
      }),
    } as never);
    const settled = outgoing.project(
      lane,
      [
        {
          key: "canon:obs",
          clientMessageId: "c-obs",
          author: "Supervisor",
          authorKind: "human",
          sessionId: "s_planner",
          mine: true,
          when: Date.now(),
          body: "observe settle",
        },
      ],
      "Supervisor",
    );
    expect(settled[0]!.outgoingStatus).toBe("in_context");
    expect(settled[0]!.outgoingWaiting).toBeUndefined();

    // Throwing activityState falls back safely to idle -> fails cleanly on timer.
    outgoing.begin(lane, {
      clientMessageId: "c-throw",
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "throws on probe",
      canonical: [],
      isCurrent: () => true,
      activityState: () => {
        throw new Error("stale probe");
      },
      retry: async () => {},
    });
    outgoing.confirmTier(lane, "c-throw", "hook");
    shouldThrow = true;
    vi.advanceTimersByTime(30_000);
    const failed = outgoing.project(lane, [], "Supervisor").find((r) => r.clientMessageId === "c-throw");
    expect(failed?.outgoingStatus).toBe("failed");
    expect(failed?.outgoingWaiting).toBeUndefined();
  });
});
