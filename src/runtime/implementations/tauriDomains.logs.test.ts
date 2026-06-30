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
      "logs.window",
    ]);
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
