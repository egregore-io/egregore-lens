// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeAguiFrame } from "@/runtime/agui/types";
import { decodeLaneFrame, subscribeLane } from "@/runtime/lanes/laneChannel";
import {
  recentRendererEvents,
  reportRendererFailure,
} from "@/lib/rendererLog";
import {
  emitChatStreamLog,
  emitNexusPluginLog,
  flushChatStreamLogsNow,
} from "../../plugins/lens.nexus/ui/chatStreamLog";

describe("Silent-failure instrumentation into unified Lens Logs", () => {
  afterEach(() => {
    delete (globalThis as { lensElectron?: unknown }).lensElectron;
    vi.restoreAllMocks();
  });

  it("records reportRendererFailure, malformed AG-UI SSE frames, and malformed lane frames in rendererLog ring", () => {
    const beforeCount = recentRendererEvents(500).length;

    reportRendererFailure("files.preview.refresh_failed", "lens.explorer.preview", "read failed", {
      error: new Error("EACCES"),
      details: { path: "/tmp/secret.txt" },
    });
    expect(decodeAguiFrame("data: {bad-json\n\n")).toEqual([]);
    expect(decodeLaneFrame("data: {broken-lane-json\n\n")).toBeNull();

    const recent = recentRendererEvents(500);
    expect(recent.length).toBeGreaterThanOrEqual(beforeCount);
    const messages = recent.map((entry) => entry.message);
    expect(messages.some((m) => m.includes("[files.preview.refresh_failed]"))).toBe(true);
    expect(messages.some((m) => m.includes("[chat.agui.frame_decode_failed]"))).toBe(true);
    expect(messages.some((m) => m.includes("[runtime.lane.frame_dropped]"))).toBe(true);
  });

  it("routes lens.nexus non-chat and chat diagnostics through logs.append_nexus_events with canonical components", () => {
    const invoke = vi.fn(async () => ({ appended: 2, path: "/tmp/lens-nexus.jsonl" }));
    (globalThis as { lensElectron?: { invoke: typeof invoke } }).lensElectron = { invoke };

    emitNexusPluginLog({
      component: "lens.nexus.accounts",
      event: "accounts.usage_probe.failed",
      level: "warn",
      outcome: "fail",
      summary: "usage probe failed for codex",
      data: { provider: "codex" },
    });
    emitChatStreamLog({
      event: "chat.auto_continue.dispatch_failed",
      level: "warn",
      outcome: "fail",
      agent: "verifier",
      sessionId: "s_1",
      summary: "auto-continue dispatch failed",
    });
    flushChatStreamLogsNow();

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("logs.append_nexus_events", {
      entries: [
        expect.objectContaining({
          component: "lens.nexus.accounts",
          event: "accounts.usage_probe.failed",
          level: "warn",
          outcome: "fail",
        }),
        expect.objectContaining({
          component: "lens.nexus.chat",
          event: "chat.auto_continue.dispatch_failed",
          agent: "verifier",
          session_id: "s_1",
        }),
      ],
    });
  });

  it("subscribeLane skips empty/comment SSE lines and reports malformed JSON once", async () => {
    let listener: ((payload: unknown) => void) | undefined;
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "lanes.subscribe") {
        return { ok: true, kind: "event", headSeq: 0, resync: false };
      }
      return { ok: true };
    });
    const on = vi.fn((_event: string, cb: (payload: unknown) => void) => {
      listener = cb;
      return () => {};
    });
    (
      globalThis as {
        lensElectron?: {
          invoke: typeof invoke;
          on: typeof on;
        };
      }
    ).lensElectron = { invoke, on };

    const sub = await subscribeLane("lens.board/items", () => {}, {
      pluginId: "lens.viewer",
      createChannelId: () => "silent_channel_1",
    });

    const beforeLen = recentRendererEvents(500).length;

    listener?.(": keepalive\n\n");
    listener?.("\n");
    expect(
      recentRendererEvents(500)
        .slice(beforeLen)
        .filter((e) => e.message.includes("[runtime.lane.frame_dropped]")),
    ).toHaveLength(0);

    listener?.("data: {malformed-json\n\n");
    const afterMalformed = recentRendererEvents(500)
      .slice(beforeLen)
      .filter((e) => e.message.includes("[runtime.lane.frame_dropped]"));
    expect(afterMalformed).toHaveLength(1);
    expect(afterMalformed[0]?.message).toContain("dropped malformed JSON lane frame");

    listener?.('data: {"type":"CUSTOM","name":"other"}\n\n');
    const afterUnrecognized = recentRendererEvents(500)
      .slice(beforeLen)
      .filter((e) => e.message.includes("[runtime.lane.frame_dropped]"));
    expect(afterUnrecognized).toHaveLength(2);
    expect(afterUnrecognized[1]?.message).toContain("dropped unrecognized lane frame");

    await sub.close();
  });
});
