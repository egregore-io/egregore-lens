import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_SENT_SETTLE_TIMEOUT_MS, SessionOutgoingRows } from "./sessionOutgoing";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const message = { clientMessageId: "m", gateway: "http://g", agentId: "a", sessionId: "s", text: "hello", canonical: [] };

it("takes silence for nothing while the line is down, and for a missing record only after it is back", () => {
  let unheard = true;
  const rows = new SessionOutgoingRows();
  rows.begin("lane", { ...message, isCurrent: () => true, unheard: () => unheard, retry: async () => {} });
  rows.confirmTier("lane", "m", "proxy");
  const status = () => rows.rowOf("lane", "outgoing:m");
  vi.advanceTimersByTime(3 * DEFAULT_SENT_SETTLE_TIMEOUT_MS);
  expect(status()?.unrecorded).toBeUndefined();
  unheard = false;
  vi.advanceTimersByTime(DEFAULT_SENT_SETTLE_TIMEOUT_MS);
  expect(status()?.unrecorded).toBe(true);
});

it("offers a message that never arrived again under its own ID, also when the break ended what it was bound to", async () => {
  const retry = vi.fn(async () => {});
  const rows = new SessionOutgoingRows();
  // Nothing has to be looked up before it goes: it is known that it never came, and its ID is the same.
  const checkDelivered = vi.fn();
  rows.begin("lane", { ...message, isCurrent: () => false, retry, checkDelivered });
  expect(rows.neverArrived("other", "m", () => true)).toBe(false);
  expect(rows.neverArrived("lane", "m", () => true)).toBe(true);
  expect(rows.rowOf("lane", "outgoing:m")).toMatchObject({ clientMessageId: "m", unrecorded: true });
  await rows.retry("lane", "outgoing:m");
  expect(retry).toHaveBeenCalledWith("m");
  expect(checkDelivered).not.toHaveBeenCalled();
});

it("never offers a message again that is in the agent's context", () => {
  const rows = new SessionOutgoingRows();
  rows.begin("lane", { ...message, isCurrent: () => true, retry: async () => {} });
  rows.confirmRecorded("lane", "m", "hello");
  expect(rows.neverArrived("lane", "m", () => true)).toBe(false);
});
