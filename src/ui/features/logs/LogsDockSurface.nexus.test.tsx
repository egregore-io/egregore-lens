// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LensRuntimeProvider } from "@/runtime";
import { LogsDockSurface } from "./LogsDockSurface";

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => ({ sessionId: "s_active" }),
}));

describe("LogsDockSurface Nexus structured filters", () => {
  it("shows Agent/Event/Trace/Outcome filters for nexus source and filters by clicked trace chip", async () => {
    const search = vi.fn().mockResolvedValue({
      lines: [
        {
          id: "nexus:1",
          source_id: "nexus",
          raw: '{"event":"recording.child.exit","trace_id":"tr_click_42"}',
          raw_hash: "h1",
          message: "[recording.child.exit] hook exited",
          level: "ERROR",
          component: "gateway",
          seen_at: "2026-12-15T10:00:00Z",
          timestamp_text: "2026-12-15T10:00:00Z",
          event: "recording.child.exit",
          trace_id: "tr_click_42",
          outcome: "fail",
          agent_id: "verifier",
        },
      ],
      truncated: false,
    });
    const runtime = {
      logs: {
        sources: vi.fn().mockResolvedValue({
          sources: [
            { id: "egregore", label: "Egregore debug", kind: "file", available: true, live: false },
            { id: "nexus", label: "Nexus (all services)", kind: "sqlite", available: true, live: true },
          ],
          capabilities: { driver_available: true, vector_available: false, semantic_available: false },
        }),
        ingest: vi.fn().mockResolvedValue({
          indexed_lines: 0,
          indexed_chunks: 0,
          errors: [],
          capabilities: { driver_available: true, vector_available: false, semantic_available: false },
        }),
        facets: vi.fn().mockResolvedValue({
          sources: ["nexus"],
          levels: ["ERROR", "INFO"],
          components: ["gateway", "daemon"],
          agents: ["verifier", "triage"],
          events: ["recording.child.exit", "daemon.boot.ready"],
          outcomes: ["fail", "ok"],
        }),
        search,
        semanticSearch: vi.fn(),
        window: vi.fn(),
      },
    } as never;

    render(
      <LensRuntimeProvider runtime={runtime}>
        <LogsDockSurface />
      </LensRuntimeProvider>,
    );

    const sourceSelect = await screen.findByLabelText("Log source");
    await waitFor(() => expect(sourceSelect.querySelector('option[value="nexus"]')).not.toBeNull());
    fireEvent.change(sourceSelect, { target: { value: "nexus" } });

    const agentInput = await screen.findByLabelText("Agent filter");
    const eventInput = screen.getByLabelText("Event filter");
    const outcomeSelect = screen.getByLabelText("Outcome filter");
    fireEvent.change(agentInput, { target: { value: "verifier" } });
    fireEvent.change(eventInput, { target: { value: "recording.*" } });
    fireEvent.change(outcomeSelect, { target: { value: "fail" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await waitFor(() => {
      const lastCall = search.mock.calls.at(-1)?.[0];
      expect(lastCall?.source).toBe("nexus");
      expect(lastCall?.scope).toBe("all");
      expect(lastCall?.filters).toEqual({
        agents: ["verifier"],
        events: ["recording.*"],
        outcomes: ["fail"],
      });
    });

    const traceChip = await screen.findByRole("button", { name: "tr_click_42" });
    fireEvent.click(traceChip);

    await waitFor(() => {
      const lastCall = search.mock.calls.at(-1)?.[0];
      expect(lastCall?.filters?.trace_id).toBe("tr_click_42");
    });
  });
});
