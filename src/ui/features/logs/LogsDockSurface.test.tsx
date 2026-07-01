// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeLogSemanticSearchHit } from "@/runtime/implementations/tauriDomains";

const mockSources = vi.fn();
const mockIngest = vi.fn();
const mockSearch = vi.fn();
const mockSemanticSearch = vi.fn();
const mockFacets = vi.fn();
const mockWindow = vi.fn();
let mockSessionId: string | null = "session-1";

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
    sessionId: mockSessionId,
  }),
}));

import { LogsDockSurface } from "./LogsDockSurface";

const capabilities = {
  driver_available: true,
  reason: "embedding provider is not configured",
  semantic_available: false,
  vector_available: true,
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, reject, resolve };
}

function logLine(overrides: Partial<{
  id: string;
  component: string | null;
  level: string | null;
  message: string;
  source_id: string;
}> = {}) {
  const id = overrides.id ?? "line-1";
  return {
    id,
    component: overrides.component ?? "egregore.core.agent.base",
    content_hash: `c-${id}`,
    level: overrides.level ?? "INFO",
    line_number: 42,
    logger: overrides.component ?? "egregore.core.agent.base",
    message: overrides.message ?? "provider bridge ready",
    raw: `18:28:55.255 INFO egregore.core.agent.base: ${
      overrides.message ?? "provider bridge ready"
    }`,
    raw_hash: `h-${id}`,
    seen_at: "2026-06-30T10:28:55Z",
    sent_at: "18:28:55.255",
    session_id: "session-1",
    source_id: overrides.source_id ?? "egregore",
    source_path: "/tmp/egregore-debug.log",
    task_id: null,
    timestamp_sort: "2026-06-30T18:28:55.255",
    timestamp_text: "18:28:55.255",
  };
}

describe("LogsDockSurface", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSessionId = "session-1";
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
          id: "egregore-lens",
          kind: "file",
          label: "Current Lens log",
          live: false,
          path: "/tmp/lens.log",
        },
        {
          available: true,
          id: "session_pact",
          kind: "session",
          label: "Session PACT timeline",
          live: false,
          path: null,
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
      components: ["egregore.core.agent.base", "lens.runtime"],
      levels: ["DEBUG", "INFO", "ERROR"],
      max_time: "2026-06-30T19:00:00.000",
      min_time: "2026-06-30T18:00:00.000",
      sources: ["egregore", "egregore-lens", "session_pact"],
    });
    mockSearch.mockResolvedValue({
      capabilities,
      error: null,
      fallback_scope: null,
      lines: [
        logLine(),
      ],
    });
    mockSemanticSearch.mockResolvedValue({
      capabilities,
      fallback_scope: null,
      hits: [],
      unavailable_reason: "embedding provider is not configured",
    });
  });

  it("does not repeat the logs title inside the dock surface", () => {
    const { container } = render(<LogsDockSurface />);

    expect(container.querySelector(".lens-logs-title")).toBeNull();
    expect(screen.getByLabelText("Logs")).toBeTruthy();
  });

  it("keeps the session id visually stronger than the session label", () => {
    const { container } = render(<LogsDockSurface />);

    expect(container.querySelector(".lens-logs-session-label")?.textContent).toBe(
      "Session",
    );
    expect(container.querySelector(".lens-logs-session-id")?.textContent).toBe(
      "session-1",
    );
  });

  it("ingests and searches current-session logs on load", async () => {
    render(<LogsDockSurface />);

    expect(await screen.findByText("provider bridge ready")).toBeTruthy();
    expect(mockSources).toHaveBeenCalled();
    expect(mockIngest).toHaveBeenCalledWith({
      include_session_pact: true,
      max_bytes: 8000000,
      session_id: "session-1",
      source: "egregore",
    });
    expect(mockSearch).toHaveBeenCalledWith({
      filters: null,
      limit: 200,
      pattern: "",
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    expect(mockFacets).toHaveBeenCalledWith({
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    expect(screen.getByText("Semantic search unavailable")).toBeTruthy();
  });

  it("still searches logs when a stale bridge does not expose facets yet", async () => {
    mockFacets.mockRejectedValueOnce(
      new Error("logs.facets: unknown command 'logs.facets'"),
    );

    render(<LogsDockSurface />);

    expect(await screen.findByText("provider bridge ready")).toBeTruthy();
    expect(mockFacets).toHaveBeenCalledWith({
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    expect(mockSearch).toHaveBeenCalledWith({
      filters: null,
      limit: 200,
      pattern: "",
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    expect(screen.getByText("Column filters unavailable")).toBeTruthy();
    expect(
      screen.queryByText(/unknown command 'logs\.facets'/),
    ).toBeNull();
  });

  it("clears the loading state if the query changes during initial load", async () => {
    const deferredSources = createDeferred<{
      capabilities: typeof capabilities;
      sources: Array<{
        available: boolean;
        id: string;
        kind: string;
        label: string;
        live: boolean;
        path: string | null;
      }>;
    }>();
    mockSources.mockReturnValueOnce(deferredSources.promise);

    render(<LogsDockSurface />);
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "typed while loading" },
    });
    deferredSources.resolve({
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
      ],
    });

    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(mockIngest).toHaveBeenCalledWith({
      include_session_pact: true,
      max_bytes: 8000000,
      session_id: "session-1",
      source: "egregore",
    });
    expect(mockFacets).toHaveBeenCalledWith({
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    expect(mockSearch).toHaveBeenCalledWith({
      filters: null,
      limit: 200,
      pattern: "",
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    expect((screen.getByLabelText("Log search") as HTMLInputElement).value).toBe(
      "typed while loading",
    );
  });

  it("marks log rows with severity levels for color-coded scanning", async () => {
    render(<LogsDockSurface />);

    const message = await screen.findByText("provider bridge ready");
    const row = message.closest(".lens-logs-line");
    expect(row?.getAttribute("data-level")).toBe("info");
    expect(row?.querySelector(".lens-logs-line-level")?.getAttribute("data-level")).toBe(
      "info",
    );
  });

  it("marks error log rows with an alert class for the bounding box treatment", async () => {
    mockSearch.mockResolvedValue({
      capabilities,
      error: null,
      fallback_scope: null,
      lines: [
        logLine({
          id: "line-error",
          level: "ERROR",
          message: "provider bridge failed",
        }),
      ],
    });

    render(<LogsDockSurface />);

    const message = await screen.findByText("provider bridge failed");
    const row = message.closest(".lens-logs-line");
    expect(row?.getAttribute("data-level")).toBe("error");
    expect(row?.classList.contains("lens-logs-line-error")).toBe(true);
  });

  it("expands a log row on click to show the full raw line", async () => {
    const raw =
      "00:28:44.054 INFO egregore.providers.core.provider: [WIRE] [12] role=tool tool_call_id=call_00_Lva4DJr8JRf084OVAL9H7533 content='<shell session=\"137b7cf7\" cwd=\"/home/developer/Projects/egregore-lens\" history_count=\"2\" tokens=\"397\"><shell_history>[No prior commands in viewport]</shell_history><current_input>ls -la /home/developer/Downloads</current_input></shell>'";
    mockSearch.mockResolvedValue({
      capabilities,
      error: null,
      fallback_scope: null,
      lines: [
        {
          ...logLine({
            id: "line-wire",
            message: "[WIRE] role=tool content='<shell...'",
          }),
          raw,
        },
      ],
    });

    render(<LogsDockSurface />);

    const message = await screen.findByText("[WIRE] role=tool content='<shell...'");
    expect(screen.queryByText(raw)).toBeNull();

    const row = message.closest(".lens-logs-line")!;
    expect(row.querySelectorAll('[role="gridcell"]')).toHaveLength(5);

    fireEvent.click(row);

    expect(screen.getByText(raw)).toBeTruthy();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(row.querySelectorAll('[role="gridcell"]')).toHaveLength(5);
    const group = row.closest(".lens-logs-line-group");
    expect(group?.getAttribute("role")).toBe("rowgroup");
    const detailRow = group?.querySelector(".lens-logs-line-detail-row");
    expect(detailRow?.getAttribute("role")).toBe("row");
    expect(detailRow?.querySelectorAll('[role="gridcell"]')).toHaveLength(1);
  });

  it("runs regex searches through the logs runtime", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "provider" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith({
        filters: null,
        limit: 200,
        pattern: "provider",
        scope: "current_session",
        session_id: "session-1",
        source: "egregore",
      }),
    );
  });

  it("ignores stale regex search results after the source changes", async () => {
    const staleSearch = createDeferred<{
      capabilities: typeof capabilities;
      error: null;
      fallback_scope: null;
      lines: ReturnType<typeof logLine>[];
    }>();
    mockSearch.mockImplementation((request) => {
      if (request.source === "egregore" && request.pattern === "stale") {
        return staleSearch.promise;
      }
      if (request.source === "egregore-lens") {
        return Promise.resolve({
          capabilities,
          error: null,
          fallback_scope: null,
          lines: [
            logLine({
              id: "line-current-source",
              component: "lens.runtime",
              message: "current source result",
              source_id: "egregore-lens",
            }),
          ],
        });
      }
      return Promise.resolve({
        capabilities,
        error: null,
        fallback_scope: null,
        lines: [logLine()],
      });
    });

    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "stale" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ pattern: "stale", source: "egregore" }),
      ),
    );

    fireEvent.change(screen.getByLabelText("Log source"), {
      target: { value: "egregore-lens" },
    });
    expect(await screen.findByText("current source result")).toBeTruthy();

    staleSearch.resolve({
      capabilities,
      error: null,
      fallback_scope: null,
      lines: [
        logLine({
          id: "line-stale-regex",
          message: "stale regex result",
          source_id: "egregore",
        }),
      ],
    });

    await waitFor(() => expect(screen.queryByText("stale regex result")).toBeNull());
    expect(screen.getByText("current source result")).toBeTruthy();
  });

  it("ignores stale regex search results after the query changes", async () => {
    const staleSearch = createDeferred<{
      capabilities: typeof capabilities;
      error: null;
      fallback_scope: null;
      lines: ReturnType<typeof logLine>[];
    }>();
    mockSearch.mockImplementation((request) => {
      if (request.source === "egregore" && request.pattern === "stale") {
        return staleSearch.promise;
      }
      return Promise.resolve({
        capabilities,
        error: null,
        fallback_scope: null,
        lines: [logLine()],
      });
    });

    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "stale" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ pattern: "stale", source: "egregore" }),
      ),
    );

    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "newer query" },
    });
    staleSearch.resolve({
      capabilities,
      error: null,
      fallback_scope: null,
      lines: [
        logLine({
          id: "line-stale-query",
          message: "stale query result",
        }),
      ],
    });

    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.queryByText("stale query result")).toBeNull();
    expect((screen.getByLabelText("Log search") as HTMLInputElement).value).toBe(
      "newer query",
    );
  });

  it("loads the selected session PACT source", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log source"), {
      target: { value: "session_pact" },
    });

    await waitFor(() =>
      expect(mockIngest).toHaveBeenLastCalledWith({
        include_session_pact: true,
        max_bytes: 8000000,
        session_id: "session-1",
        source: "session_pact",
      }),
    );
    expect(mockSearch).toHaveBeenLastCalledWith({
      filters: null,
      limit: 200,
      pattern: "",
      scope: "current_session",
      session_id: "session-1",
      source: "session_pact",
    });
  });

  it("clears query and returns to regex mode when source reloads", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "provider bridge" },
    });

    fireEvent.change(screen.getByLabelText("Log source"), {
      target: { value: "egregore-lens" },
    });

    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith({
        filters: null,
        limit: 200,
        pattern: "",
        scope: "current_session",
        session_id: "session-1",
        source: "egregore-lens",
      }),
    );
    expect((screen.getByLabelText("Log search") as HTMLInputElement).value).toBe(
      "",
    );
    expect(
      (screen.getByLabelText("Log search mode") as HTMLSelectElement).value,
    ).toBe("regex");
  });

  it("reloads facets before searching refreshed logs", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await waitFor(() => expect(mockIngest).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockFacets).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockSearch).toHaveBeenCalledTimes(2));
    expect(mockFacets).toHaveBeenLastCalledWith({
      scope: "current_session",
      session_id: "session-1",
      source: "egregore",
    });
    const refreshedFacetOrder = mockFacets.mock.invocationCallOrder.at(-1);
    const refreshedSearchOrder = mockSearch.mock.invocationCallOrder.at(-1);
    expect(refreshedFacetOrder).toBeDefined();
    expect(refreshedSearchOrder).toBeDefined();
    expect(refreshedFacetOrder!).toBeLessThan(refreshedSearchOrder!);
  });

  it("labels ingest counts as new rows after repair-only refreshes", async () => {
    mockIngest.mockResolvedValue({
      capabilities,
      errors: [],
      indexed_chunks: 0,
      indexed_lines: 0,
    });

    render(<LogsDockSurface />);

    expect(await screen.findByText("0 new lines / 0 new chunks")).toBeTruthy();
    expect(await screen.findByText("provider bridge ready")).toBeTruthy();
  });

  it("renders source time level component message columns without a message filter", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    expect(screen.getByRole("columnheader", { name: /Source/ })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /Time/ })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /Level/ })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /Component/ })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: /^Message$/ })).toBeTruthy();
    expect(screen.queryByLabelText("Filter message")).toBeNull();
    expect(screen.queryByText("Line")).toBeNull();
    expect(screen.queryByText("Logger")).toBeNull();
  });

  it("sends source filters through a source dropdown", async () => {
    const { container } = render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.click(screen.getByTitle("Filter source"));
    expect(
      screen.getByRole("grid").querySelector(".lens-logs-column-filterbar"),
    ).toBeNull();
    expect(container.querySelector(".lens-logs-column-filterbar")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Source filter"), {
      target: { value: "egregore-lens" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply source filter" }));

    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({ sources: ["egregore-lens"] }),
        }),
      ),
    );
  });

  it("sends categorical level filters through a level dropdown", async () => {
    const { container } = render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.click(screen.getByTitle("Filter level"));
    expect(
      screen.getByRole("grid").querySelector(".lens-logs-column-filterbar"),
    ).toBeNull();
    expect(container.querySelector(".lens-logs-column-filterbar")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Level filter"), {
      target: { value: "DEBUG" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply level filter" }));

    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({ levels: ["DEBUG"] }),
        }),
      ),
    );
  });

  it("does not mark draft filters as active until they are applied", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.click(screen.getByTitle("Filter level"));
    fireEvent.change(screen.getByLabelText("Level filter"), {
      target: { value: "DEBUG" },
    });

    expect(screen.queryByText("1 column filter")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Apply level filter" }));

    expect(await screen.findByText("1 column filter")).toBeTruthy();
  });

  it("sends time range filters through logs search", async () => {
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.click(screen.getByTitle("Filter time"));
    fireEvent.change(screen.getByLabelText("Time from"), {
      target: { value: "2026-06-30T18:00:00.000" },
    });
    fireEvent.change(screen.getByLabelText("Time to"), {
      target: { value: "2026-06-30T18:30:00.000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply time filter" }));

    await waitFor(() =>
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({
            time_from: "2026-06-30T18:00:00.000",
            time_to: "2026-06-30T18:30:00.000",
          }),
        }),
      ),
    );
  });

  it("applies column filters through semantic search in semantic mode", async () => {
    mockSemanticSearch.mockResolvedValueOnce({
      capabilities: { ...capabilities, semantic_available: true },
      fallback_scope: null,
      hits: [
        {
          chunk: {
            id: "chunk-1",
            source_id: "egregore",
            text: "semantic provider bridge context",
          },
          distance: 0.125,
          lines: [
            {
              id: "line-semantic",
              component: "egregore.core.agent.base",
              content_hash: "c-semantic",
              level: "DEBUG",
              line_number: 43,
              logger: "egregore.core.agent.base",
              message: "semantic provider bridge match",
              raw: "18:28:56.255 DEBUG egregore.core.agent.base: semantic provider bridge match",
              raw_hash: "h-semantic",
              seen_at: "2026-06-30T10:28:56Z",
              sent_at: "18:28:56.255",
              session_id: "session-1",
              source_id: "egregore",
              source_path: "/tmp/egregore-debug.log",
              task_id: null,
              timestamp_sort: "2026-06-30T18:28:56.255",
              timestamp_text: "18:28:56.255",
            },
          ],
        },
      ],
      unavailable_reason: null,
    });
    const { container } = render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "provider bridge" },
    });
    fireEvent.click(screen.getByTitle("Filter level"));
    fireEvent.change(screen.getByLabelText("Level filter"), {
      target: { value: "DEBUG" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply level filter" }));

    await waitFor(() =>
      expect(mockSemanticSearch).toHaveBeenLastCalledWith({
        filters: expect.objectContaining({ levels: ["DEBUG"] }),
        limit: 25,
        query: "provider bridge",
        scope: "current_session",
        session_id: "session-1",
        source: "egregore",
      }),
    );
    expect(mockSearch).toHaveBeenCalledTimes(1);
    const semanticGroup = container.querySelector(".lens-logs-semantic-hit");
    expect(semanticGroup).not.toBeNull();
    expect(screen.getByText("semantic provider bridge context")).toBeTruthy();
    expect(
      Array.from(semanticGroup?.children ?? []).map((child) =>
        child.getAttribute("role"),
      ),
    ).toEqual(["row", "rowgroup"]);
    expect(
      semanticGroup?.querySelector(".lens-logs-line-group")?.getAttribute("role"),
    ).toBe("rowgroup");
  });

  it("keeps semantic results current when the query has surrounding whitespace", async () => {
    mockSemanticSearch.mockResolvedValueOnce({
      capabilities: { ...capabilities, semantic_available: true },
      fallback_scope: null,
      hits: [
        {
          chunk: {
            end_line_id: "line-semantic-spaced",
            id: "chunk-semantic-spaced",
            redaction_version: 1,
            source_id: "egregore",
            start_line_id: "line-semantic-spaced",
            text: "semantic spaced context",
          },
          distance: 0.125,
          lines: [
            logLine({
              id: "line-semantic-spaced",
              level: "DEBUG",
              message: "semantic spaced result",
            }),
          ],
        },
      ],
      unavailable_reason: null,
    });

    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: " provider bridge " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() =>
      expect(mockSemanticSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          query: "provider bridge",
          source: "egregore",
        }),
      ),
    );
    expect(await screen.findByText("semantic spaced result")).toBeTruthy();
  });

  it("does not render completed semantic results as plain rows after query edits", async () => {
    mockSemanticSearch.mockResolvedValueOnce({
      capabilities: { ...capabilities, semantic_available: true },
      fallback_scope: null,
      hits: [
        {
          chunk: {
            end_line_id: "line-completed-semantic",
            id: "chunk-completed-semantic",
            redaction_version: 1,
            source_id: "egregore",
            start_line_id: "line-completed-semantic",
            text: "completed semantic context",
          },
          distance: 0.125,
          lines: [
            logLine({
              id: "line-completed-semantic",
              level: "DEBUG",
              message: "completed semantic result",
            }),
          ],
        },
      ],
      unavailable_reason: null,
    });

    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "provider bridge" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("completed semantic result")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "different semantic query" },
    });

    await waitFor(() =>
      expect(screen.queryByText("completed semantic result")).toBeNull(),
    );
  });

  it("ignores stale semantic search results after the source changes", async () => {
    const staleSemantic = createDeferred<{
      capabilities: typeof capabilities;
      fallback_scope: null;
      hits: RuntimeLogSemanticSearchHit[];
      unavailable_reason: null;
    }>();
    mockSemanticSearch.mockImplementation((request) => {
      if (request.source === "egregore" && request.query === "stale") {
        return staleSemantic.promise;
      }
      return Promise.resolve({
        capabilities: { ...capabilities, semantic_available: true },
        fallback_scope: null,
        hits: [],
        unavailable_reason: null,
      });
    });
    mockSearch.mockImplementation((request) => {
      if (request.source === "egregore-lens") {
        return Promise.resolve({
          capabilities,
          error: null,
          fallback_scope: null,
          lines: [
            logLine({
              id: "line-current-semantic-source",
              component: "lens.runtime",
              message: "semantic current source result",
              source_id: "egregore-lens",
            }),
          ],
        });
      }
      return Promise.resolve({
        capabilities,
        error: null,
        fallback_scope: null,
        lines: [logLine()],
      });
    });

    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "stale" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(mockSemanticSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "stale", source: "egregore" }),
      ),
    );

    fireEvent.change(screen.getByLabelText("Log source"), {
      target: { value: "egregore-lens" },
    });
    expect(await screen.findByText("semantic current source result")).toBeTruthy();

    staleSemantic.resolve({
      capabilities: { ...capabilities, semantic_available: true },
      fallback_scope: null,
      hits: [
        {
          chunk: {
            end_line_id: "line-stale-semantic",
            id: "chunk-stale-semantic",
            redaction_version: 1,
            source_id: "egregore",
            start_line_id: "line-stale-semantic",
            text: "stale semantic context",
          },
          distance: 0.2,
          lines: [
            logLine({
              id: "line-stale-semantic",
              message: "stale semantic result",
              source_id: "egregore",
            }),
          ],
        },
      ],
      unavailable_reason: null,
    });

    await waitFor(() =>
      expect(screen.queryByText("stale semantic result")).toBeNull(),
    );
    expect(screen.getByText("semantic current source result")).toBeTruthy();
  });

  it("ignores stale semantic search results after the mode changes", async () => {
    const staleSemantic = createDeferred<{
      capabilities: typeof capabilities;
      fallback_scope: null;
      hits: RuntimeLogSemanticSearchHit[];
      unavailable_reason: null;
    }>();
    mockSemanticSearch.mockImplementation((request) => {
      if (request.source === "egregore" && request.query === "stale mode") {
        return staleSemantic.promise;
      }
      return Promise.resolve({
        capabilities: { ...capabilities, semantic_available: true },
        fallback_scope: null,
        hits: [],
        unavailable_reason: null,
      });
    });

    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "stale mode" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(mockSemanticSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: "stale mode", source: "egregore" }),
      ),
    );

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "regex" },
    });
    staleSemantic.resolve({
      capabilities: { ...capabilities, semantic_available: true },
      fallback_scope: null,
      hits: [
        {
          chunk: {
            end_line_id: "line-stale-mode",
            id: "chunk-stale-mode",
            redaction_version: 1,
            source_id: "egregore",
            start_line_id: "line-stale-mode",
            text: "stale mode context",
          },
          distance: 0.2,
          lines: [
            logLine({
              id: "line-stale-mode",
              message: "stale semantic mode result",
              source_id: "egregore",
            }),
          ],
        },
      ],
      unavailable_reason: null,
    });

    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(screen.queryByText("stale semantic mode result")).toBeNull();
    expect(
      (screen.getByLabelText("Log search mode") as HTMLSelectElement).value,
    ).toBe("regex");
  });

  it("clears semantic results when reloading a different source", async () => {
    mockSemanticSearch.mockResolvedValueOnce({
      capabilities: { ...capabilities, semantic_available: true },
      fallback_scope: null,
      hits: [
        {
          chunk: {
            id: "chunk-stale",
            source_id: "egregore",
            text: "semantic stale context",
          },
          distance: 0.2,
          lines: [
            {
              id: "line-stale",
              component: "egregore.core.agent.base",
              content_hash: "c-stale",
              level: "INFO",
              line_number: 44,
              logger: "egregore.core.agent.base",
              message: "semantic stale hit",
              raw: "18:28:57.255 INFO egregore.core.agent.base: semantic stale hit",
              raw_hash: "h-stale",
              seen_at: "2026-06-30T10:28:57Z",
              sent_at: "18:28:57.255",
              session_id: "session-1",
              source_id: "egregore",
              source_path: "/tmp/egregore-debug.log",
              task_id: null,
              timestamp_sort: "2026-06-30T18:28:57.255",
              timestamp_text: "18:28:57.255",
            },
          ],
        },
      ],
      unavailable_reason: null,
    });
    render(<LogsDockSurface />);
    await screen.findByText("provider bridge ready");

    fireEvent.change(screen.getByLabelText("Log search mode"), {
      target: { value: "semantic" },
    });
    fireEvent.change(screen.getByLabelText("Log search"), {
      target: { value: "stale" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("semantic stale hit")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Log source"), {
      target: { value: "egregore-lens" },
    });

    await waitFor(() =>
      expect(mockIngest).toHaveBeenLastCalledWith({
        include_session_pact: true,
        max_bytes: 8000000,
        session_id: "session-1",
        source: "egregore-lens",
      }),
    );
    expect(screen.queryByText("semantic stale hit")).toBeNull();
  });

  it("labels legacy unscoped fallback results", async () => {
    mockSearch.mockResolvedValueOnce({
      capabilities,
      error: null,
      fallback_scope: "unscoped_legacy",
      lines: [
        {
          id: "line-legacy",
          component: "lens.runtime",
          content_hash: "c2",
          level: "INFO",
          line_number: 7,
          logger: "lens.runtime",
          message: "legacy provider bridge ready",
          raw: "2026-06-30 00:00:00,000 INFO lens.runtime: legacy provider bridge ready",
          raw_hash: "h2",
          seen_at: "2026-06-30T00:00:00Z",
          sent_at: "2026-06-30T00:00:00Z",
          session_id: null,
          source_id: "egregore-lens",
          source_path: "/tmp/lens.log",
          task_id: null,
          timestamp_sort: "2026-06-30T00:00:00Z",
          timestamp_text: "2026-06-30T00:00:00Z",
        },
      ],
    });

    render(<LogsDockSurface />);

    expect(await screen.findByText("legacy provider bridge ready")).toBeTruthy();
    expect(screen.getByText("including unscoped legacy lines")).toBeTruthy();
  });
});
