import { describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  hasBackendBridge: vi.fn(() => true),
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    args,
    command,
    message_id: "message-1",
    mode: "before",
    path: "/tmp/lens-themes",
  })),
  withTimeout: vi.fn((promise: Promise<unknown>) => promise),
}));

import { invokeBackend } from "../transports/nativeBackend";
import { resolveRewindTargetForMessage } from "./tauriCommands";
import { openThemesFolder } from "./tauriDomains";

describe("runtime canonical wire names", () => {
  it("uses canonical wires for context rewind and theme folder commands", async () => {
    await resolveRewindTargetForMessage("message-1", "before", "session-1");
    await openThemesFolder();

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "context.resolve_rewind",
      "themes.open_folder",
    ]);
  });
});
