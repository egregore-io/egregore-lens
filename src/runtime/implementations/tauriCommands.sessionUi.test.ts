import { describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
    rows: {},
    state: null,
    surfaces: {},
  })),
  withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  hasBackendBridge: vi.fn(() => true),
}));

import { invokeBackend } from "../transports/nativeBackend";
import {
  getSessionUiHydration,
  replaceSessionUiRows,
  upsertSessionSurfaceState,
  upsertSessionUiRow,
  upsertSessionUiState,
} from "./tauriCommands";

describe("session UI cache runtime commands", () => {
  it("uses canonical sessions wire names", async () => {
    const row = {
      event_end_id: null,
      event_start_id: null,
      kind: "message",
      payload: {},
      row_id: "row-1",
      seq: 1,
      session_id: "session-1",
      surface: "chat",
    };

    await upsertSessionUiState("session-1", { layout: { railOpen: true } });
    await upsertSessionSurfaceState("session-1", "chat", {
      state: { active: true },
      viewport: { stickToEnd: true },
    });
    await upsertSessionUiRow(row);
    await replaceSessionUiRows("session-1", "chat", [row]);
    await getSessionUiHydration("session-1", [{ surface: "chat" }]);

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "sessions.upsert_session_ui_state",
      "sessions.upsert_session_surface_state",
      "sessions.upsert_session_ui_row",
      "sessions.replace_session_ui_rows",
      "sessions.get_session_ui_hydration",
    ]);
  });
});
