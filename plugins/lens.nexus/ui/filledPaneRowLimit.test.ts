import { expect, it } from "vitest";
import { FILLED_PANE_ROW_LIMIT, LARGE_ROW_LIMIT, NexusSessionStreamStore, SESSION_STREAM_ROW_LIMIT } from "./sessionStreamStore";

const live = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `r${i}`, occurrenceId: `r${i}`, role: "agent", when: i + 1, text: `row ${i}`, settled: true }));

it("holds more rows only for a chat that still has to fill its pane", () => {
  const store = new NexusSessionStreamStore();
  store.seed("followed", live(SESSION_STREAM_ROW_LIMIT), false);
  store.seed("read", live(10), false);
  store.setReadFurtherUp("read", true);
  expect(store.rowLimit("followed")).toBe(SESSION_STREAM_ROW_LIMIT);
  expect(store.makeRoomAbove("followed", LARGE_ROW_LIMIT)).toBe(true);
  expect(store.rowLimit("followed")).toBe(FILLED_PANE_ROW_LIMIT);
  expect(store.makeRoomAbove("followed", FILLED_PANE_ROW_LIMIT)).toBe(false);
  expect(store.rowLimit("read")).toBe(LARGE_ROW_LIMIT);
});
