import { describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: vi.fn(
    async (command: string, args: Record<string, unknown>) => ({
      args,
      capabilities: {
        driver_available: true,
        reason: "embedding provider is not configured",
        semantic_available: false,
        vector_available: true,
      },
      command,
      errors: [],
      hits: [],
      lines: [],
      sources: [],
    }),
  ),
}));

import { invokeBackend } from "../transports/nativeBackend";
import {
  appendLogData,
  appendLogInteractions,
  appendLogRendererEvents,
  facetsLogs,
  ingestLogs,
  listLogSources,
  readLogWindow,
  searchLogs,
  semanticSearchLogs,
} from "./tauriDomains";

describe("logs runtime domain", () => {
  it("calls namespaced backend commands", async () => {
    await listLogSources();
    await ingestLogs({ max_bytes: 4096, source: "lens" });
    await searchLogs({ pattern: "provider", session_id: "s1" });
    await semanticSearchLogs({ query: "provider bridge", session_id: "s1" });
    await appendLogData({
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          mono: 123.4,
          dir: "recv",
          channel: "agui:RUN_STARTED",
          corr: "s1",
          seq: 12,
          payload: { type: "RUN_STARTED" },
        },
      ],
    });
    await appendLogInteractions({
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          category: "click",
          message: "pointerdown",
          session_id: "s1",
        },
      ],
    });
    await appendLogRendererEvents({
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          level: "WARN",
          component: "lens.layout",
          message: "slot lock forced closed",
          session_id: "s1",
        },
      ],
    });
    await readLogWindow({
      line_number: 42,
      session_id: "s1",
      source_id: "lens",
    });

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "logs.sources",
      "logs.ingest",
      "logs.search",
      "logs.semantic_search",
      "logs.append_data",
      "logs.append_interactions",
      "logs.append_renderer_events",
      "logs.window",
    ]);
  });

  it("invokes logs.append_data with data-flow entries", async () => {
    await appendLogData({
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          mono: 123.4,
          dir: "recv",
          channel: "agui:RUN_STARTED",
          corr: "s1",
          seq: 12,
          payload: { type: "RUN_STARTED" },
        },
      ],
    });

    expect(invokeBackend).toHaveBeenCalledWith("logs.append_data", {
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          mono: 123.4,
          dir: "recv",
          channel: "agui:RUN_STARTED",
          corr: "s1",
          seq: 12,
          payload: { type: "RUN_STARTED" },
        },
      ],
    });
  });

  it("invokes logs.append_interactions with interaction entries", async () => {
    await appendLogInteractions({
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          category: "click",
          message: "pointerdown",
          session_id: "s1",
          details: { surfaceId: "logs" },
        },
      ],
    });

    expect(invokeBackend).toHaveBeenCalledWith("logs.append_interactions", {
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          category: "click",
          message: "pointerdown",
          session_id: "s1",
          details: { surfaceId: "logs" },
        },
      ],
    });
  });

  it("invokes logs.append_renderer_events with renderer log entries", async () => {
    await appendLogRendererEvents({
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          level: "WARN",
          component: "lens.layout",
          message: "slot lock forced closed",
          session_id: "s1",
          details: { region: "bottom" },
        },
      ],
    });

    expect(invokeBackend).toHaveBeenCalledWith("logs.append_renderer_events", {
      entries: [
        {
          t: 1782813723456,
          at: "10:02:03.456",
          level: "WARN",
          component: "lens.layout",
          message: "slot lock forced closed",
          session_id: "s1",
          details: { region: "bottom" },
        },
      ],
    });
  });

  it("invokes logs.facets", async () => {
    await facetsLogs({ source: "egregore", session_id: "s1" });

    expect(invokeBackend).toHaveBeenCalledWith("logs.facets", {
      source: "egregore",
      session_id: "s1",
    });
  });

  it("passes search filters to logs.search", async () => {
    await searchLogs({
      pattern: "provider",
      session_id: "s1",
      filters: {
        components: ["lens.runtime"],
        levels: ["ERROR"],
        sources: ["egregore-lens"],
        time_from: "2026-06-30T10:00:00.000",
        time_to: "2026-06-30T10:00:01.000",
      },
    });

    expect(invokeBackend).toHaveBeenCalledWith("logs.search", {
      pattern: "provider",
      session_id: "s1",
      filters: {
        components: ["lens.runtime"],
        levels: ["ERROR"],
        sources: ["egregore-lens"],
        time_from: "2026-06-30T10:00:00.000",
        time_to: "2026-06-30T10:00:01.000",
      },
    });
  });

  it("passes semantic filters to logs.semantic_search", async () => {
    await semanticSearchLogs({
      query: "provider bridge",
      session_id: "s1",
      filters: {
        components: ["lens.runtime"],
        levels: ["INFO"],
        sources: ["egregore-lens"],
        time_from: "2026-06-30T10:00:00.000",
        time_to: "2026-06-30T10:00:01.000",
      },
    });

    expect(invokeBackend).toHaveBeenCalledWith("logs.semantic_search", {
      query: "provider bridge",
      session_id: "s1",
      filters: {
        components: ["lens.runtime"],
        levels: ["INFO"],
        sources: ["egregore-lens"],
        time_from: "2026-06-30T10:00:00.000",
        time_to: "2026-06-30T10:00:01.000",
      },
    });
  });

  it("omits null log command defaults before invoking backend", async () => {
    await ingestLogs({
      include_session_pact: null,
      max_bytes: null,
      source: null,
    });
    await searchLogs({
      pattern: "x",
      scope: null,
      source: null,
    });
    await semanticSearchLogs({
      query: "x",
      scope: null,
      source: null,
    });
    await facetsLogs({
      scope: null,
      source: null,
    });

    expect(invokeBackend).toHaveBeenCalledWith("logs.ingest", {});
    expect(invokeBackend).toHaveBeenCalledWith("logs.search", {
      pattern: "x",
    });
    expect(invokeBackend).toHaveBeenCalledWith("logs.semantic_search", {
      query: "x",
    });
    expect(invokeBackend).toHaveBeenCalledWith("logs.facets", {});
  });
});
