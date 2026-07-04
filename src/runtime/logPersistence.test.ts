import { describe, expect, it, vi } from "vitest";

vi.mock("./transports/nativeBackend", () => ({
  PROFILE_COMMAND_TIMEOUT_MS: 10_000,
  hasBackendBridge: vi.fn(() => true),
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    appended: Array.isArray(args.entries) ? args.entries.length : 0,
    command,
    path: "dev-logs.jsonl",
  })),
  invokeBackendWithDevFallback: vi.fn(),
}));

import { invokeBackend } from "./transports/nativeBackend";
import {
  appendRuntimeLogData,
  appendRuntimeLogInteractions,
  appendRuntimeLogRendererEvents,
  runtimeLogPersistenceAvailable,
} from "./logPersistence";

describe("runtime log persistence", () => {
  it("routes append calls through the logs runtime surface", async () => {
    expect(runtimeLogPersistenceAvailable()).toBe(true);

    await appendRuntimeLogData([
      { t: 1, dir: "recv", channel: "agui", payload: { delta: "hi" } },
    ]);
    await appendRuntimeLogInteractions([
      { t: 2, category: "click", message: "open" },
    ]);
    await appendRuntimeLogRendererEvents([
      { t: 3, level: "WARN", component: "lens.test", message: "warning" },
    ]);

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "logs.append_data",
      "logs.append_interactions",
      "logs.append_renderer_events",
    ]);
  });
});
