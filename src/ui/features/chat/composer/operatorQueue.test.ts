import { describe, expect, it } from "vitest";
import type { PendingMessage } from "@/ports";
import { selectOperatorQueue, withoutBusQueueMessages } from "./operatorQueue";

const row = (overrides: Partial<PendingMessage>): PendingMessage => ({
  id: overrides.id ?? "r",
  content: overrides.content ?? "x",
  timestamp: 0,
  ...overrides,
});

describe("selectOperatorQueue", () => {
  it("returns the same queue object when no bus rows are present", () => {
    const queue = {
      pendingMessages: [row({ id: "a", queueOrigin: "operator" })],
      nativeQueueSummary: {
        trayCount: 1,
        trayMessageCount: 1,
        trayCapacity: 16,
        overflowCount: 0,
        sending: true,
        sendNowAvailable: false,
      },
    };
    expect(selectOperatorQueue(queue)).toBe(queue);
    expect(withoutBusQueueMessages(queue.pendingMessages)).toBe(
      queue.pendingMessages,
    );
  });

  it("drops bus rows and subtracts exactly their tray/overflow counts", () => {
    const view = selectOperatorQueue({
      pendingMessages: [
        row({ id: "own", queueOrigin: "operator", queueLocation: "agent_tray", queueMessageCount: 1 }),
        row({ id: "bus1", queueOrigin: "bus", queueLocation: "agent_tray", queueMessageCount: 3 }),
        row({ id: "tui", queueOrigin: "terminal", queueLocation: "agent_tray", queueMessageCount: 1 }),
        row({ id: "bus2", queueOrigin: "bus", queueLocation: "nexus_overflow", deliveryEvidence: "nexus_overflow" }),
        row({ id: "own-over", queueOrigin: "operator", queueLocation: "nexus_overflow", deliveryEvidence: "nexus_overflow" }),
      ],
      nativeQueueSummary: {
        trayCount: 3,
        trayMessageCount: 5,
        trayCapacity: 16,
        overflowCount: 2,
        sending: true,
        sendNowAvailable: false,
      },
    });
    expect(view.pendingMessages.map((m) => m.id)).toEqual(["own", "tui", "own-over"]);
    expect(view.nativeQueueSummary).toMatchObject({
      trayCount: 2,
      trayMessageCount: 2,
      overflowCount: 1,
      sending: true,
    });
  });

  it("clears sending when the flush only carries bus deliveries", () => {
    const view = selectOperatorQueue({
      pendingMessages: [
        row({ id: "bus1", queueOrigin: "bus", queueLocation: "agent_tray", queueMessageCount: 2 }),
      ],
      nativeQueueSummary: {
        trayCount: 1,
        trayMessageCount: 2,
        trayCapacity: 16,
        overflowCount: 0,
        sending: true,
        sendNowAvailable: false,
      },
    });
    expect(view.pendingMessages).toEqual([]);
    expect(view.nativeQueueSummary).toMatchObject({
      trayCount: 0,
      trayMessageCount: 0,
      sending: false,
    });
  });
});
