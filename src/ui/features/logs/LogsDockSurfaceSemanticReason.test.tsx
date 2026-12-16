// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    sessionId: "session-semantic",
  }),
}));

import { LogsDockSurface } from "./LogsDockSurface";

describe("LogsDockSurface semantic capability reason display", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockFacets.mockResolvedValue({
      components: [],
      levels: ["INFO"],
      max_time: null,
      min_time: null,
      sources: ["egregore-lens"],
    });
  });

  it("displays the exact capabilities.reason when semantic search is unavailable", async () => {
    const unavailableCaps = {
      driver_available: true,
      vector_available: true,
      semantic_available: false,
      reason: "local bge-small ONNX model not found in /tmp/models",
    };
    mockSources.mockResolvedValue({ capabilities: unavailableCaps, sources: [] });
    mockIngest.mockResolvedValue({
      capabilities: unavailableCaps,
      errors: [],
      indexed_chunks: 0,
      indexed_lines: 0,
    });
    mockSearch.mockResolvedValue({
      capabilities: unavailableCaps,
      error: null,
      fallback_scope: null,
      lines: [],
    });

    render(<LogsDockSurface />);

    const note = await screen.findByTestId("logs-semantic-unavailable");
    expect(note.textContent).toContain("Semantic search unavailable");
    expect(note.textContent).toContain("local bge-small ONNX model not found in /tmp/models");
  });

  it("hides the semantic unavailable note when semantic search is available", async () => {
    const readyCaps = {
      driver_available: true,
      vector_available: true,
      semantic_available: true,
      reason: null,
    };
    mockSources.mockResolvedValue({ capabilities: readyCaps, sources: [] });
    mockIngest.mockResolvedValue({
      capabilities: readyCaps,
      errors: [],
      indexed_chunks: 2,
      indexed_lines: 4,
    });
    mockSearch.mockResolvedValue({
      capabilities: readyCaps,
      error: null,
      fallback_scope: null,
      lines: [],
    });

    render(<LogsDockSurface />);

    await screen.findByText("4 new lines / 2 new chunks");
    expect(screen.queryByTestId("logs-semantic-unavailable")).toBeNull();
  });
});
