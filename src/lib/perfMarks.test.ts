// @vitest-environment jsdom
import { performance as timeline } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as logPersistence from "@/runtime/logPersistence";
import {
  LENS_PERF_TARGETS_MS,
  flushLensPerfMarks,
  getLensPerfMarks,
  recordLensPerfMark,
  resetLensPerfMarksForTest,
  startLensPerfMark,
} from "./perfMarks";

afterEach(() => {
  resetLensPerfMarksForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Lens perf marks (cold_open, chat_switch, refresh)", () => {
  it("records browser marks, evaluates launch targets, and sanitizes details", () => {
    const markSpy = vi.spyOn(performance, "mark");
    const open = recordLensPerfMark("cold_open", 1250.456, {
      source: "app.mount",
      details: { mountDeltaMs: 180.5, nested: { ignored: true } },
    });
    const sw = recordLensPerfMark("chat_switch", 195.2, {
      source: "nexus.runtime",
      details: { mode: "dm", cached: false },
    });
    const ref = recordLensPerfMark("refresh", 88.9, {
      source: "nexus.runtime",
      details: { trigger: "reveal", ok: true },
    });

    expect(LENS_PERF_TARGETS_MS).toMatchObject({
      cold_open: 1000,
      chat_switch: 150,
      refresh: 300,
      pane_first_paint: 300,
      interaction_paint: 100,
      history_load: 500,
      lifecycle_ready: 3000,
      ui_stall: 50,
    });
    expect(open).toMatchObject({
      schemaVersion: 1,
      kind: "cold_open",
      duration_ms: 1250.46,
      target_ms: 1000,
      within_target: false,
      details: { mountDeltaMs: 180.5 },
    });
    expect(sw).toMatchObject({
      kind: "chat_switch",
      duration_ms: 195.2,
      target_ms: 150,
      within_target: false,
    });
    expect(ref).toMatchObject({
      kind: "refresh",
      within_target: true,
    });
    expect(markSpy).toHaveBeenCalledWith("lens:cold_open", expect.any(Object));
    expect(markSpy).toHaveBeenCalledWith("lens:chat_switch", expect.any(Object));
    expect(markSpy).toHaveBeenCalledWith("lens:refresh", expect.any(Object));
    expect(getLensPerfMarks()).toHaveLength(3);
    expect(window.__lensPerfMarks).toHaveLength(3);
  });

  it("bounds repeated browser timings without losing other spans or recent samples", () => {
    vi.stubGlobal("performance", timeline);
    recordLensPerfMark("lifecycle_ready", 42);
    for (let duration = 1; duration <= 401; duration++) {
      recordLensPerfMark("ui_stall", duration);
    }

    const marks = timeline.getEntriesByName("lens:ui_stall", "mark");
    const measures = timeline.getEntriesByName("lens:ui_stall", "measure");
    expect(marks.length).toBeLessThanOrEqual(200);
    expect(marks.at(-1)).toMatchObject({ detail: { durationMs: 401 } });
    expect(measures).toHaveLength(marks.length);
    expect(measures.at(-1)?.duration).toBeCloseTo(401);
    expect(timeline.getEntriesByName("lens:lifecycle_ready")).toHaveLength(2);
    expect(getLensPerfMarks()).toHaveLength(200);
    expect(getLensPerfMarks().at(-1)?.duration_ms).toBe(401);
  });

  it("supports single-fire startLensPerfMark handles, cancellation, and backend persistence", async () => {
    vi.spyOn(logPersistence, "runtimeLogPersistenceAvailable").mockReturnValue(true);
    const persistSpy = vi
      .spyOn(logPersistence, "appendRuntimePerfMarks")
      .mockResolvedValue({ appended: 1, path: "/tmp/perf-marks.jsonl" });

    const cancelled = startLensPerfMark("chat_switch", { source: "nexus.runtime" });
    cancelled.cancel();
    expect(cancelled.finish({ cached: true })).toBeNull();

    const active = startLensPerfMark("refresh", {
      source: "nexus.runtime",
      details: { trigger: "delta" },
    });
    const first = active.finish({ ok: true });
    const second = active.finish({ ok: false });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(first?.details).toEqual({ trigger: "delta", ok: true });

    await flushLensPerfMarks();
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(persistSpy.mock.calls[0]?.[0]).toHaveLength(1);
    expect(persistSpy.mock.calls[0]?.[0]?.[0]?.kind).toBe("refresh");
  });
});
