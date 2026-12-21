// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { profileUiTrace as marketplaceProfileUiTrace } from "@/ui/features/app-pages/marketplace/model/profileHelpers";
import { profileUiTrace as settingsProfileUiTrace } from "@/ui/features/app-pages/settings/profile/utils";

const mockSources = vi.fn();
const mockIngest = vi.fn();
const mockSearch = vi.fn();
const mockSemanticSearch = vi.fn();
const mockFacets = vi.fn();
const mockWindow = vi.fn();

vi.mock("@/runtime", () => ({
  useLensRuntime: () => ({
    logs: {
      sources: mockSources,
      ingest: mockIngest,
      search: mockSearch,
      semanticSearch: mockSemanticSearch,
      facets: mockFacets,
      window: mockWindow,
    },
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({
    sessionId: "session-unified",
  }),
}));

import { LogsDockSurface } from "./LogsDockSurface";

const capabilities = {
  driver_available: true,
  reason: "embedding provider is not configured",
  semantic_available: false,
  vector_available: true,
};

describe("LogsDockSurface unified defaults and trace gating", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.removeItem("lens:profile-trace");
    delete (globalThis as Record<string, unknown>).__LENS_PROFILE_TRACE__;
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSources.mockResolvedValue({
      capabilities,
      sources: [
        {
          available: true,
          id: "egregore",
          kind: "file",
          label: "Egregore debug",
          live: false,
          path: "/tmp/egregore-debug.log",
        },
        {
          available: true,
          id: "lens_nexus_chat",
          kind: "file",
          label: "Nexus chat stream",
          live: false,
          path: "/tmp/lens-nexus-chat.jsonl",
        },
        {
          available: true,
          id: "nexus",
          kind: "sqlite",
          label: "Nexus (all services)",
          live: true,
          path: "/tmp/logs.db",
        },
      ],
    });
    mockIngest.mockResolvedValue({
      capabilities,
      errors: [],
      indexed_chunks: 1,
      indexed_lines: 1,
    });
    mockFacets.mockResolvedValue({
      agents: ["keeper", "verifier"],
      components: ["gateway", "lens.nexus.chat"],
      events: ["chat.lane.frozen", "daemon.boot.ready"],
      levels: ["INFO", "ERROR"],
      max_time: "2026-12-16T10:00:05.000Z",
      min_time: "2026-12-16T10:00:00.000Z",
      outcomes: ["ok", "fail"],
      sources: ["egregore", "lens_nexus_chat", "nexus"],
    });
    mockSearch.mockResolvedValue({
      capabilities,
      error: null,
      fallback_scope: null,
      lines: [
        {
          id: "nexus:1",
          agent_id: "verifier",
          component: "gateway",
          content_hash: "c-1",
          event: "daemon.boot.ready",
          level: "INFO",
          line_number: 1,
          logger: "daemon.boot.ready",
          message: "[daemon.boot.ready] daemon started",
          outcome: "ok",
          raw: '{"event":"daemon.boot.ready"}',
          raw_hash: "h-1",
          seen_at: "2026-12-16T10:00:05.000Z",
          sent_at: "2026-12-16T10:00:05.000Z",
          session_id: null,
          source_id: "nexus",
          source_path: "/tmp/logs.db",
          task_id: null,
          timestamp_sort: "2026-12-16T10:00:05.000Z",
          timestamp_text: "2026-12-16T10:00:05.000Z",
          trace_id: "tr_1",
        },
      ],
    });
  });

  it("defaults to All sources first with unified scope and structured filters", async () => {
    render(<LogsDockSurface />);

    expect(await screen.findByText("[daemon.boot.ready] daemon started")).toBeTruthy();
    const select = screen.getByLabelText("Log source") as HTMLSelectElement;
    expect(select.value).toBe("all");
    expect(select.options[0]?.value).toBe("all");
    expect(select.options[0]?.textContent).toBe("All sources");
    expect(screen.getByLabelText("Structured log filters")).toBeTruthy();
    expect(screen.getByLabelText("Agent filter")).toBeTruthy();
    expect(screen.getByLabelText("Event filter")).toBeTruthy();
    expect(screen.getByLabelText("Trace ID filter")).toBeTruthy();
    expect(screen.getByLabelText("Outcome filter")).toBeTruthy();

    fireEvent.change(select, { target: { value: "lens_nexus_chat" } });
    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          scope: "all",
          source: "lens_nexus_chat",
        }),
      ),
    );
    expect(screen.getByLabelText("Structured log filters")).toBeTruthy();

    fireEvent.change(select, { target: { value: "egregore" } });
    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          scope: "current_session",
          source: "egregore",
        }),
      ),
    );
    expect(screen.queryByLabelText("Structured log filters")).toBeNull();
  });

  it("gates profileUiTrace behind explicit opt-in and never logs via console.info", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});

    marketplaceProfileUiTrace("load", { count: 1 });
    settingsProfileUiTrace("save", { ok: true });
    expect(infoSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();

    window.localStorage.setItem("lens:profile-trace", "1");
    marketplaceProfileUiTrace("load", { count: 2 });
    settingsProfileUiTrace("save", { ok: true });
    expect(infoSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledTimes(2);
  });
});
