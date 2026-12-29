import { humanizeEnumToken } from "@/lib/humanLabels";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Filter, RefreshCw, Search, X } from "lucide-react";
import {
  getChatOrderAuditSnapshot,
  subscribeChatOrderAudit,
} from "@/lib/chatOrderAudit";
import { useLensRuntime } from "@/runtime";
import type {
  LogIndexCapabilities,
  LogSourceInfo,
  RuntimeLogColumnFilters,
  RuntimeLogFacetResult,
  RuntimeLogLine,
  RuntimeLogSemanticSearchHit,
} from "@/runtime/types/logs";
import { useChatPort } from "@/stores/session/sessions";
import { Button, Input, Select } from "@/ui/design/primitives";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import "./logs-dock.css";

const DEFAULT_SOURCE = "all";
const DEFAULT_LIMIT = 200;
const DEFAULT_MAX_BYTES = 8_000_000;

type SearchMode = "regex" | "semantic";
type ColumnFilterKey = "source" | "time" | "level" | "component";
type ColumnKey = ColumnFilterKey | "message";
type FilterableColumn = {
  key: ColumnFilterKey;
  label: string;
  filter: true;
};
type DisplayColumn = {
  key: Exclude<ColumnKey, ColumnFilterKey>;
  label: string;
  filter: false;
};

const COLUMNS: Array<FilterableColumn | DisplayColumn> = [
  { key: "source", label: "Source", filter: true },
  { key: "time", label: "Time", filter: true },
  { key: "level", label: "Level", filter: true },
  { key: "component", label: "Component", filter: true },
  { key: "message", label: "Message", filter: false },
] as const;

const EMPTY_FACETS: RuntimeLogFacetResult = {
  components: [],
  levels: [],
  max_time: null,
  min_time: null,
  sources: [],
};
const COMMON_LEVELS = ["TRACE", "DEBUG", "INFO", "WARNING", "WARN", "ERROR", "LOG"];

interface LogFilterDraft {
  sources: string[];
  levels: string[];
  components: string[];
  agent: string;
  event: string;
  trace_id: string;
  outcome: string;
  time_from: string;
  time_to: string;
}

const NEXUS_OUTCOMES = ["ok", "fail", "retry", "held", "timeout", "skip", "cancelled"] as const;

interface SemanticHitState {
  filtersKey: string;
  hits: RuntimeLogSemanticSearchHit[];
  query: string;
  sessionId: string | null;
  source: string;
}

interface RequestIdentity {
  filtersKey: string;
  mode: SearchMode;
  query: string;
  serial: number;
  sessionId: string | null;
  source: string;
}

interface RequestOptions {
  filters?: RuntimeLogColumnFilters | null;
  mode?: SearchMode;
  query?: string;
}

function createEmptyFilters(): LogFilterDraft {
  return {
    agent: "",
    components: [],
    event: "",
    levels: [],
    outcome: "",
    sources: [],
    time_from: "",
    time_to: "",
    trace_id: "",
  };
}

function isUnifiedOrStructuredSource(source: string): boolean {
  return (
    source === "all" ||
    source === "nexus" ||
    source === "lens_nexus" ||
    source === "lens_nexus_chat"
  );
}

export function LogsDockSurface(_props: Partial<PaneContributionRenderProps>) {
  const runtime = useLensRuntime();
  const chat = useChatPort();
  const sessionId = chat.sessionId ?? null;
  const [sources, setSources] = useState<LogSourceInfo[]>([]);
  const [capabilities, setCapabilities] =
    useState<LogIndexCapabilities | null>(null);
  const [source, setSource] = useState(DEFAULT_SOURCE);
  const [mode, setMode] = useState<SearchMode>("regex");
  const [query, setQuery] = useState("");
  const [lines, setLines] = useState<RuntimeLogLine[]>([]);
  const [facets, setFacets] = useState<RuntimeLogFacetResult>(EMPTY_FACETS);
  const [semanticHits, setSemanticHits] = useState<SemanticHitState | null>(
    null,
  );
  const [busy, setBusy] = useState<"load" | "search" | "semantic" | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [ingestSummary, setIngestSummary] = useState<string | null>(null);
  const [semanticUnavailable, setSemanticUnavailable] = useState<string | null>(
    null,
  );
  const [facetUnavailable, setFacetUnavailable] = useState<string | null>(null);
  const [scopeFallback, setScopeFallback] = useState<string | null>(null);
  const [activeColumnFilter, setActiveColumnFilter] =
    useState<ColumnFilterKey | null>(null);
  const [filterDraft, setFilterDraft] = useState<LogFilterDraft>(() =>
    createEmptyFilters(),
  );
  const [appliedFilters, setAppliedFilters] = useState<LogFilterDraft>(() =>
    createEmptyFilters(),
  );
  const [componentFilterQuery, setComponentFilterQuery] = useState("");
  const [liveTail, setLiveTail] = useState(false);
  const requestSerialRef = useRef(0);
  const appliedFilterKey = filterDraftKey(appliedFilters);
  const currentQueryKey = requestQueryKey(mode, query);
  const requestContextRef = useRef({
    filtersKey: appliedFilterKey,
    mode,
    query: currentQueryKey,
    sessionId,
    source,
  });

  if (
    requestContextRef.current.sessionId !== sessionId ||
    requestContextRef.current.source !== source
  ) {
    requestContextRef.current = {
      filtersKey: appliedFilterKey,
      mode,
      query: currentQueryKey,
      sessionId,
      source,
    };
    requestSerialRef.current += 1;
  } else if (
    requestContextRef.current.query !== currentQueryKey ||
    requestContextRef.current.mode !== mode ||
    requestContextRef.current.filtersKey !== appliedFilterKey
  ) {
    requestContextRef.current = {
      filtersKey: appliedFilterKey,
      mode,
      query: currentQueryKey,
      sessionId,
      source,
    };
  }

  const beginRequest = (options: RequestOptions = {}): RequestIdentity => {
    const requestMode = options.mode ?? mode;
    const requestQuery = requestQueryKey(requestMode, options.query ?? query);
    const requestFiltersKey = filterPayloadKey(
      options.filters === undefined
        ? buildFilterPayload(appliedFilters)
        : options.filters,
    );
    const request = {
      filtersKey: requestFiltersKey,
      mode: requestMode,
      query: requestQuery,
      serial: requestSerialRef.current + 1,
      sessionId,
      source,
    };
    requestSerialRef.current = request.serial;
    requestContextRef.current = {
      filtersKey: requestFiltersKey,
      mode: requestMode,
      query: requestQuery,
      sessionId,
      source,
    };
    return request;
  };

  const isCurrentRequest = (request: RequestIdentity) =>
    requestSerialRef.current === request.serial &&
    requestContextRef.current.filtersKey === request.filtersKey &&
    requestContextRef.current.mode === request.mode &&
    requestContextRef.current.query === request.query &&
    requestContextRef.current.sessionId === request.sessionId &&
    requestContextRef.current.source === request.source;
  const isLatestRequest = (request: RequestIdentity) =>
    requestSerialRef.current === request.serial;
  const isCurrentLoadRequest = (request: RequestIdentity) =>
    isLatestRequest(request) &&
    requestContextRef.current.sessionId === request.sessionId &&
    requestContextRef.current.source === request.source;

  useEffect(() => {
    const resetFilters = createEmptyFilters();
    const resetPayload = buildFilterPayload(resetFilters);
    const request = beginRequest({
      filters: resetPayload,
      mode: "regex",
      query: "",
    });
    let cancelled = false;
    const isCurrentLoad = () => !cancelled && isCurrentLoadRequest(request);
    async function load() {
      setBusy("load");
      setError(null);
      setMode("regex");
      setQuery("");
      setFilterDraft(resetFilters);
      setAppliedFilters(resetFilters);
      setSemanticHits(null);
      setLines([]);
      setFacets(EMPTY_FACETS);
      setFacetUnavailable(null);
      try {
        const sourceResult = await runtime.logs.sources();
        if (!isCurrentLoad()) return;
        setSources(sourceResult.sources);
        setCapabilities(sourceResult.capabilities);

        const ingestResult = await runtime.logs.ingest({
          include_session_pact: true,
          max_bytes: DEFAULT_MAX_BYTES,
          session_id: sessionId,
          source,
        });
        if (!isCurrentLoad()) return;
        setCapabilities(ingestResult.capabilities);
        setIngestSummary(formatIngestSummary(ingestResult));
        if (ingestResult.errors.length > 0) {
          setError(ingestResult.errors.join("; "));
        }

        const facetResult = await loadFacets(runtime, sessionId, source);
        if (!isCurrentLoad()) return;
        if (facetResult) {
          setFacets(facetResult);
          setFacetUnavailable(null);
        } else {
          setFacets(EMPTY_FACETS);
          setFacetUnavailable("Column filters unavailable");
        }

        const searchResult = await runtime.logs.search({
          filters: resetPayload,
          limit: DEFAULT_LIMIT,
          pattern: "",
          scope: isUnifiedOrStructuredSource(source) ? "all" : "current_session",
          session_id: sessionId,
          source,
        });
        if (!isCurrentLoad()) return;
        setLines(searchResult.lines);
        setScopeFallback(searchResult.fallback_scope ?? null);
        setCapabilities(searchResult.capabilities ?? ingestResult.capabilities);
        setSemanticUnavailable(
          semanticUnavailableReason(searchResult.capabilities ?? ingestResult.capabilities),
        );
        if (searchResult.error) setError(searchResult.error);
      } catch (caught) {
        if (isCurrentLoad()) setError(formatError(caught));
      } finally {
        if (!cancelled && isLatestRequest(request)) setBusy(null);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, source]);

  const availableSources = useMemo(
    () => sources.filter((entry) => entry.available || entry.live),
    [sources],
  );
  const sourceOptions = availableSources;
  const activeColumnFilterConfig = activeColumnFilter
    ? COLUMNS.find((entry) => entry.key === activeColumnFilter)
    : null;
  const sourceFilterOptions = useMemo(
    () => buildSourceFilterOptions(sourceOptions, facets.sources),
    [facets.sources, sourceOptions],
  );
  const levelFilterOptions = useMemo(
    () => buildLevelFilterOptions(facets.levels, lines),
    [facets.levels, lines],
  );
  const activeColumnFilterCount = countFilters(appliedFilters);
  const visibleSemanticHits =
    semanticHits?.source === source &&
    semanticHits.sessionId === sessionId &&
    semanticHits.query === query.trim() &&
    semanticHits.filtersKey === appliedFilterKey
      ? semanticHits.hits
      : [];

  const runRegexSearch = async (
    filters: RuntimeLogColumnFilters | null = buildFilterPayload(appliedFilters),
  ) => {
    const request = beginRequest({ filters, mode, query });
    setBusy("search");
    setError(null);
    setSemanticHits(null);
    try {
      const result = await runtime.logs.search({
        filters,
        limit: DEFAULT_LIMIT,
        pattern: query,
        scope: isUnifiedOrStructuredSource(source) ? "all" : "current_session",
        session_id: sessionId,
        source,
      });
      if (!isCurrentRequest(request)) return;
      setLines(result.lines);
      setScopeFallback(result.fallback_scope ?? null);
      setCapabilities(result.capabilities ?? capabilities);
      setSemanticUnavailable(
        semanticUnavailableReason(result.capabilities ?? capabilities),
      );
      if (result.error) setError(result.error);
    } catch (caught) {
      if (isCurrentRequest(request)) setError(formatError(caught));
    } finally {
      if (isLatestRequest(request)) setBusy(null);
    }
  };

  const runSemanticSearch = async (
    filters: RuntimeLogColumnFilters | null = buildFilterPayload(appliedFilters),
  ) => {
    const trimmed = query.trim();
    if (!trimmed) {
      await runRegexSearch(filters);
      return;
    }
    const request = beginRequest({ filters, mode, query: trimmed });
    setBusy("semantic");
    setError(null);
    try {
      const result = await runtime.logs.semanticSearch({
        filters,
        limit: 25,
        query: trimmed,
        scope: isUnifiedOrStructuredSource(source) ? "all" : "current_session",
        session_id: sessionId,
        source,
      });
      if (!isCurrentRequest(request)) return;
      setCapabilities(result.capabilities);
      setSemanticUnavailable(
        result.unavailable_reason ?? semanticUnavailableReason(result.capabilities),
      );
      setScopeFallback(result.fallback_scope ?? null);
      setSemanticHits({
        filtersKey: request.filtersKey,
        hits: result.hits,
        query: trimmed,
        sessionId,
        source,
      });
    } catch (caught) {
      if (isCurrentRequest(request)) setError(formatError(caught));
    } finally {
      if (isLatestRequest(request)) setBusy(null);
    }
  };

  const runSearch = () => {
    if (mode === "semantic") {
      void runSemanticSearch();
      return;
    }
    void runRegexSearch();
  };

  const applyFilters = () => {
    const nextFilters = { ...filterDraft };
    setAppliedFilters(nextFilters);
    const payload = buildFilterPayload(nextFilters);
    if (mode === "semantic") {
      void runSemanticSearch(payload);
      return;
    }
    void runRegexSearch(payload);
  };

  const filterByTraceId = (traceId: string) => {
    const nextFilters: LogFilterDraft = { ...filterDraft, trace_id: traceId };
    setFilterDraft(nextFilters);
    setAppliedFilters(nextFilters);
    void runRegexSearch(buildFilterPayload(nextFilters));
  };

  useEffect(() => {
    if (!liveTail || mode !== "regex") return;
    const timer = window.setInterval(() => {
      void runRegexSearch(buildFilterPayload(appliedFilters));
    }, 2000);
    return () => window.clearInterval(timer);
  }, [liveTail, mode, source, sessionId, query, appliedFilterKey]);

  const refresh = async () => {
    const filters = buildFilterPayload(appliedFilters);
    const request = beginRequest({ filters, mode, query });
    setBusy("load");
    setError(null);
    try {
      const result = await runtime.logs.ingest({
        include_session_pact: true,
        max_bytes: DEFAULT_MAX_BYTES,
        session_id: sessionId,
        source,
      });
      if (!isCurrentRequest(request)) return;
      setCapabilities(result.capabilities);
      setIngestSummary(formatIngestSummary(result));
      if (result.errors.length > 0) setError(result.errors.join("; "));
      const facetResult = await loadFacets(runtime, sessionId, source);
      if (!isCurrentRequest(request)) return;
      if (facetResult) {
        setFacets(facetResult);
        setFacetUnavailable(null);
      } else {
        setFacets(EMPTY_FACETS);
        setFacetUnavailable("Column filters unavailable");
      }
      if (mode === "semantic") {
        await runSemanticSearch();
      } else {
        await runRegexSearch();
      }
    } catch (caught) {
      if (isCurrentRequest(request)) setError(formatError(caught));
    } finally {
      if (isLatestRequest(request)) setBusy(null);
    }
  };

  const orderAuditSnapshot = useSyncExternalStore(
    subscribeChatOrderAudit,
    getChatOrderAuditSnapshot,
    getChatOrderAuditSnapshot,
  );
  const orderAuditSummary = useMemo(() => {
    const bySession = new Map<
      string,
      { misplacements: number; movesAfterPact: number; pactDisagreements: number }
    >();
    for (const [sid, stats] of orderAuditSnapshot.bySession) {
      bySession.set(sid, {
        misplacements: stats.misplacements,
        movesAfterPact: stats.movesAfterPact,
        pactDisagreements: stats.pactDisagreements,
      });
    }
    for (const line of lines) {
      if (line.event !== "lens.delivery.order_audit") continue;
      let parsed: Record<string, unknown> | null = null;
      if (line.raw && line.raw.trim().startsWith("{")) {
        try {
          const obj = JSON.parse(line.raw) as Record<string, unknown>;
          parsed =
            obj && typeof obj.data === "object" && obj.data !== null
              ? (obj.data as Record<string, unknown>)
              : obj;
        } catch {
          parsed = null;
        }
      }
      const sid =
        (typeof parsed?.session === "string" && parsed.session.trim()
          ? parsed.session.trim()
          : null) ??
        (typeof line.session_id === "string" && line.session_id.trim()
          ? line.session_id.trim()
          : null);
      if (!sid || orderAuditSnapshot.bySession.has(sid)) continue;
      const prev = bySession.get(sid) ?? {
        misplacements: 0,
        movesAfterPact: 0,
        pactDisagreements: 0,
      };
      const stepMoved =
        typeof parsed?.step_moved_by === "number"
          ? parsed.step_moved_by
          : typeof parsed?.moved_by === "number"
            ? parsed.moved_by
            : 0;
      const reason = typeof parsed?.reason === "string" ? parsed.reason : "";
      const pactDisagreement = parsed?.pactDisagreement === true;
      const afterPact = parsed?.after_pact === true;
      if ((stepMoved !== 0 && reason !== "arrival") || pactDisagreement) {
        prev.misplacements += 1;
      }
      if (stepMoved !== 0 && reason !== "arrival" && afterPact) {
        prev.movesAfterPact += 1;
      }
      if (pactDisagreement) {
        prev.pactDisagreements += 1;
      }
      bySession.set(sid, prev);
    }
    let totalMisplacements = 0;
    let totalMovesAfterPact = 0;
    let totalPactDisagreements = 0;
    const perSessionDetails: string[] = [];
    for (const [sid, stats] of bySession) {
      totalMisplacements += stats.misplacements;
      totalMovesAfterPact += stats.movesAfterPact;
      totalPactDisagreements += stats.pactDisagreements;
      perSessionDetails.push(
        `${sid}: ${stats.misplacements} moves (${stats.movesAfterPact} after PACT${
          stats.pactDisagreements > 0 ? `, ${stats.pactDisagreements} PACT mismatch` : ""
        })`,
      );
    }
    return {
      sessionCount: bySession.size,
      totalMisplacements,
      totalMovesAfterPact,
      totalPactDisagreements,
      tooltip: perSessionDetails.join("\n"),
    };
  }, [lines, orderAuditSnapshot]);

  return (
    <section className="lens-logs-dock" aria-label="Logs">
      <header className="lens-logs-toolbar">
        <div className="lens-logs-title-group">
          {sessionId ? (
            <span className="lens-logs-session-meta">
              <span className="lens-logs-session-label">Session</span>
              <span className="lens-logs-session-id">{shortId(sessionId)}</span>
            </span>
          ) : (
            <span className="lens-logs-session-meta">
              <span className="lens-logs-session-id">all sessions</span>
            </span>
          )}
        </div>
        <div className="lens-logs-controls">
          <Select
            aria-label="Log source"
            value={source}
            onChange={(event) => setSource(event.target.value)}
            className="lens-logs-select"
          >
            <option value="all">All sources</option>
            {sourceOptions
              .filter((entry) => entry.id !== "all")
              .map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Log search mode"
            value={mode}
            onChange={(event) => setMode(event.target.value as SearchMode)}
            className="lens-logs-select"
          >
            <option value="regex">Regex</option>
            <option value="semantic">Semantic</option>
          </Select>
          <Button
            type="button"
            size="sm"
            variant={liveTail ? "secondary" : "ghost"}
            onClick={() => setLiveTail((current) => !current)}
            className="lens-logs-icon-button"
            aria-pressed={liveTail}
            title="Auto-refresh logs every 2s"
          >
            {liveTail ? "Live: On" : "Live"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void refresh()}
            disabled={busy !== null}
            className="lens-logs-icon-button"
            title="Refresh logs"
          >
            <RefreshCw className="lens-logs-button-icon" />
            Refresh
          </Button>
        </div>
      </header>

      <div className="lens-logs-searchbar">
        <Search className="lens-logs-search-icon" />
        <Input
          aria-label="Log search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") runSearch();
          }}
          className="lens-logs-input"
          placeholder={
            mode === "semantic" ? "Describe a failure mode" : "Filter log lines"
          }
          spellCheck={false}
        />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={runSearch}
          disabled={busy !== null}
        >
          Search
        </Button>
      </div>

      {(isUnifiedOrStructuredSource(source) ||
        Boolean(
          filterDraft.agent ||
            filterDraft.event ||
            filterDraft.trace_id ||
            filterDraft.outcome,
        )) && (
        <div className="lens-logs-structured-bar" aria-label="Structured log filters">
          <Input
            aria-label="Agent filter"
            className="lens-logs-structured-input"
            list="lens-logs-agent-options"
            placeholder="Agent (e.g. reviewer)"
            spellCheck={false}
            value={filterDraft.agent}
            onChange={(event) =>
              setFilterDraft((cur) => ({ ...cur, agent: event.target.value }))
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") applyFilters();
            }}
          />
          <datalist id="lens-logs-agent-options">
            {(facets.agents ?? []).map((agent) => (
              <option key={agent} value={agent} />
            ))}
          </datalist>
          <Input
            aria-label="Event filter"
            className="lens-logs-structured-input"
            list="lens-logs-event-options"
            placeholder="Event glob (e.g. delivery.*)"
            spellCheck={false}
            value={filterDraft.event}
            onChange={(event) =>
              setFilterDraft((cur) => ({ ...cur, event: event.target.value }))
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") applyFilters();
            }}
          />
          <datalist id="lens-logs-event-options">
            {(facets.events ?? []).map((ev) => (
              <option key={ev} value={ev} />
            ))}
          </datalist>
          <Input
            aria-label="Trace ID filter"
            className="lens-logs-structured-input"
            placeholder="Trace ID (tr_...)"
            spellCheck={false}
            value={filterDraft.trace_id}
            onChange={(event) =>
              setFilterDraft((cur) => ({ ...cur, trace_id: event.target.value }))
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") applyFilters();
            }}
          />
          <Select
            aria-label="Outcome filter"
            className="lens-logs-select"
            value={filterDraft.outcome}
            onChange={(event) =>
              setFilterDraft((cur) => ({ ...cur, outcome: event.target.value }))
            }
          >
            <option value="">Any outcome</option>
            {NEXUS_OUTCOMES.map((oc) => (
              <option key={oc} value={oc}>
                {oc}
              </option>
            ))}
          </Select>
          <Button type="button" size="sm" variant="secondary" onClick={applyFilters}>
            Apply
          </Button>
          {(filterDraft.agent ||
            filterDraft.event ||
            filterDraft.trace_id ||
            filterDraft.outcome) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                const cleared: LogFilterDraft = {
                  ...filterDraft,
                  agent: "",
                  event: "",
                  trace_id: "",
                  outcome: "",
                };
                setFilterDraft(cleared);
                setAppliedFilters(cleared);
                void runRegexSearch(buildFilterPayload(cleared));
              }}
            >
              Clear
            </Button>
          )}
        </div>
      )}

      <div className="lens-logs-statusbar">
        <StatusPill capabilities={capabilities} />
        {semanticUnavailable && (
          <span
            className="lens-logs-status-note"
            data-testid="logs-semantic-unavailable"
            title={semanticUnavailable}
          >
            <span>Semantic search unavailable</span>
            <span className="lens-logs-status-reason"> — {semanticUnavailable}</span>
          </span>
        )}
        {facetUnavailable && (
          <span className="lens-logs-status-note">{facetUnavailable}</span>
        )}
        {ingestSummary && (
          <span className="lens-logs-status-note">{ingestSummary}</span>
        )}
        {orderAuditSummary.sessionCount > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="logs-order-audit-counter"
            title={
              orderAuditSummary.tooltip ||
              "Chat order audit counters by session (click to filter to lens.delivery.order_audit)"
            }
            onClick={() => {
              const next: LogFilterDraft = {
                ...filterDraft,
                event: "lens.delivery.order_audit",
              };
              setFilterDraft(next);
              setAppliedFilters(next);
              void runRegexSearch(buildFilterPayload(next));
            }}
          >
            Order moves: {orderAuditSummary.totalMisplacements} ({orderAuditSummary.sessionCount}{" "}
            {orderAuditSummary.sessionCount === 1 ? "session" : "sessions"}
            {orderAuditSummary.totalMovesAfterPact > 0
              ? ` · ${orderAuditSummary.totalMovesAfterPact} after PACT`
              : " · 0 after PACT"}
            {orderAuditSummary.totalPactDisagreements > 0
              ? ` · ${orderAuditSummary.totalPactDisagreements} PACT mismatch`
              : ""}
            )
          </Button>
        )}
        {scopeFallback === "unscoped_legacy" && (
          <span className="lens-logs-status-note">
            including unscoped legacy lines
          </span>
        )}
        {activeColumnFilterCount > 0 && (
          <span className="lens-logs-status-note">
            {activeColumnFilterCount} column filter
            {activeColumnFilterCount === 1 ? "" : "s"}
          </span>
        )}
        {busy && <span className="lens-logs-status-note">Loading</span>}
        {error && <span className="lens-logs-error">{error}</span>}
      </div>

      <div className="lens-logs-results">
        {activeColumnFilterConfig && (
          <div className="lens-logs-column-filterbar" role="presentation">
            <span className="lens-logs-column-filter-label">
              {activeColumnFilterConfig.label}
            </span>
            <ColumnFilterPanel
              activeColumnFilter={activeColumnFilter}
              componentFilterQuery={componentFilterQuery}
              facets={facets}
              filterDraft={filterDraft}
              levelFilterOptions={levelFilterOptions}
              onApply={applyFilters}
              onChange={setFilterDraft}
              onComponentFilterQueryChange={setComponentFilterQuery}
              sourceFilterOptions={sourceFilterOptions}
            />
          </div>
        )}
        <div className="lens-logs-grid" role="grid">
          <div className="lens-logs-table-head" role="row">
            {COLUMNS.map((column) => (
              column.filter ? (
                <ColumnHeader
                  key={column.key}
                  active={activeColumnFilter === column.key}
                  filtered={isColumnFiltered(appliedFilters, column.key)}
                  label={column.label}
                  onClick={() =>
                    setActiveColumnFilter((current) =>
                      current === column.key ? null : column.key,
                    )
                  }
                />
              ) : (
                <div
                  key={column.key}
                  className="lens-logs-column-head"
                  role="columnheader"
                >
                  <span>{column.label}</span>
                </div>
              )
            ))}
          </div>
          {mode === "semantic" && semanticHits ? (
            visibleSemanticHits.length > 0 ? (
              visibleSemanticHits.map((hit) => (
                <SemanticHit key={hit.chunk.id} hit={hit} />
              ))
            ) : (
              <div className="lens-logs-empty" role="row">
                <span role="gridcell">No log lines matched.</span>
              </div>
            )
          ) : lines.length === 0 ? (
            <div className="lens-logs-empty" role="row">
              <span role="gridcell">No log lines matched.</span>
            </div>
          ) : (
            lines.map((line) => (
              <LogLineRow
                key={line.id}
                line={line}
                onSelectTrace={filterByTraceId}
              />
            ))
          )}
        </div>
      </div>
    </section>
  );
}

async function loadFacets(
  runtime: ReturnType<typeof useLensRuntime>,
  sessionId: string | null,
  source: string,
): Promise<RuntimeLogFacetResult | null> {
  try {
    return await runtime.logs.facets({
      scope: isUnifiedOrStructuredSource(source) ? "all" : "current_session",
      session_id: sessionId,
      source,
    });
  } catch {
    return null;
  }
}

function ColumnFilterPanel({
  activeColumnFilter,
  componentFilterQuery,
  facets,
  filterDraft,
  levelFilterOptions,
  onApply,
  onChange,
  onComponentFilterQueryChange,
  sourceFilterOptions,
}: {
  activeColumnFilter: ColumnFilterKey | null;
  componentFilterQuery: string;
  facets: RuntimeLogFacetResult;
  filterDraft: LogFilterDraft;
  levelFilterOptions: Array<{ label: string; value: string }>;
  onApply: () => void;
  onChange: (next: LogFilterDraft) => void;
  onComponentFilterQueryChange: (value: string) => void;
  sourceFilterOptions: Array<{ label: string; value: string }>;
}) {
  if (activeColumnFilter === "source") {
    return (
      <SingleSelectFilter
        applyLabel="Apply source filter"
        clearLabel="Clear source filter"
        label="Source"
        options={sourceFilterOptions}
        placeholder="Any source"
        selected={filterDraft.sources[0] ?? ""}
        onApply={onApply}
        onSelectedChange={(source) =>
          onChange({ ...filterDraft, sources: source ? [source] : [] })
        }
      />
    );
  }

  if (activeColumnFilter === "level") {
    return (
      <SingleSelectFilter
        applyLabel="Apply level filter"
        clearLabel="Clear level filter"
        label="Level"
        options={levelFilterOptions}
        placeholder="Any level"
        selected={filterDraft.levels[0] ?? ""}
        onApply={onApply}
        onSelectedChange={(level) =>
          onChange({ ...filterDraft, levels: level ? [level] : [] })
        }
      />
    );
  }

  if (activeColumnFilter === "component") {
    return (
      <MultiSelectFilter
        applyLabel="Apply component filter"
        emptyLabel="No components"
        label="Component"
        options={facets.components}
        query={componentFilterQuery}
        selected={filterDraft.components}
        searchable
        onApply={onApply}
        onQueryChange={onComponentFilterQueryChange}
        onSelectedChange={(components) =>
          onChange({ ...filterDraft, components })
        }
      />
    );
  }

  if (activeColumnFilter === "time") {
    return (
      <TimeFilter
        filterDraft={filterDraft}
        maxTime={facets.max_time ?? ""}
        minTime={facets.min_time ?? ""}
        onApply={onApply}
        onChange={onChange}
      />
    );
  }

  return null;
}

function SingleSelectFilter({
  applyLabel,
  clearLabel,
  label,
  onApply,
  onSelectedChange,
  options,
  placeholder,
  selected,
}: {
  applyLabel: string;
  clearLabel: string;
  label: string;
  onApply: () => void;
  onSelectedChange: (next: string) => void;
  options: Array<{ label: string; value: string }>;
  placeholder: string;
  selected: string;
}) {
  return (
    <div className="lens-logs-filter-panel lens-logs-select-filter">
      <Select
        aria-label={`${label} filter`}
        className="lens-logs-filter-select"
        onChange={(event) => onSelectedChange(event.target.value)}
        value={selected}
      >
        <option value="">{placeholder}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
      <div className="lens-logs-filter-actions">
        <Button
          className="lens-logs-icon-button"
          disabled={!selected}
          onClick={() => onSelectedChange("")}
          size="sm"
          title={clearLabel}
          type="button"
          variant="ghost"
        >
          <X className="lens-logs-button-icon" />
          Clear
        </Button>
        <Button onClick={onApply} size="sm" type="button" variant="secondary">
          {applyLabel}
        </Button>
      </div>
    </div>
  );
}

function MultiSelectFilter({
  applyLabel,
  emptyLabel,
  label,
  onApply,
  onQueryChange,
  onSelectedChange,
  options,
  query = "",
  searchable = false,
  selected,
}: {
  applyLabel: string;
  emptyLabel: string;
  label: string;
  onApply: () => void;
  onQueryChange?: (value: string) => void;
  onSelectedChange: (next: string[]) => void;
  options: string[];
  query?: string;
  searchable?: boolean;
  selected: string[];
}) {
  const visibleOptions = options.filter((option) =>
    option.toLowerCase().includes(query.trim().toLowerCase()),
  );

  return (
    <div className="lens-logs-filter-panel">
      {searchable && (
        <Input
          aria-label={`${label} filter search`}
          className="lens-logs-column-filter-input"
          onChange={(event) => onQueryChange?.(event.target.value)}
          placeholder={`Find ${label.toLowerCase()}`}
          spellCheck={false}
          value={query}
        />
      )}
      <div className="lens-logs-filter-options">
        {visibleOptions.length === 0 ? (
          <span className="lens-logs-filter-empty">{emptyLabel}</span>
        ) : (
          visibleOptions.map((option) => (
            <label key={option} className="lens-logs-filter-option">
              <input
                checked={selected.includes(option)}
                onChange={(event) =>
                  onSelectedChange(
                    event.target.checked
                      ? [...selected, option]
                      : selected.filter((entry) => entry !== option),
                  )
                }
                type="checkbox"
              />
              <span>{option}</span>
            </label>
          ))
        )}
      </div>
      <div className="lens-logs-filter-actions">
        <Button
          className="lens-logs-icon-button"
          disabled={selected.length === 0}
          onClick={() => onSelectedChange([])}
          size="sm"
          title={`Clear ${label.toLowerCase()} filter`}
          type="button"
          variant="ghost"
        >
          <X className="lens-logs-button-icon" />
          Clear
        </Button>
        <Button onClick={onApply} size="sm" type="button" variant="secondary">
          {applyLabel}
        </Button>
      </div>
    </div>
  );
}

function TimeFilter({
  filterDraft,
  maxTime,
  minTime,
  onApply,
  onChange,
}: {
  filterDraft: LogFilterDraft;
  maxTime: string;
  minTime: string;
  onApply: () => void;
  onChange: (next: LogFilterDraft) => void;
}) {
  const setRange = (time_from: string, time_to: string) =>
    onChange({ ...filterDraft, time_from, time_to });
  const setLastMinutes = (minutes: number) => {
    const end = new Date();
    const start = new Date(end.getTime() - minutes * 60_000);
    setRange(start.toISOString(), end.toISOString());
  };

  return (
    <div className="lens-logs-filter-panel lens-logs-time-filter">
      <Input
        aria-label="Time from"
        className="lens-logs-column-filter-input"
        onChange={(event) =>
          onChange({ ...filterDraft, time_from: event.target.value })
        }
        placeholder={minTime || "From"}
        spellCheck={false}
        value={filterDraft.time_from}
      />
      <Input
        aria-label="Time to"
        className="lens-logs-column-filter-input"
        onChange={(event) =>
          onChange({ ...filterDraft, time_to: event.target.value })
        }
        placeholder={maxTime || "To"}
        spellCheck={false}
        value={filterDraft.time_to}
      />
      <div className="lens-logs-filter-actions">
        <Button onClick={() => setLastMinutes(5)} size="sm" type="button" variant="ghost">
          Last 5m
        </Button>
        <Button onClick={() => setLastMinutes(60)} size="sm" type="button" variant="ghost">
          Last 1h
        </Button>
        <Button
          className="lens-logs-icon-button"
          onClick={() => setRange("", "")}
          size="sm"
          type="button"
          variant="ghost"
        >
          <X className="lens-logs-button-icon" />
          Clear
        </Button>
        <Button onClick={onApply} size="sm" type="button" variant="secondary">
          Apply time filter
        </Button>
      </div>
    </div>
  );
}

function ColumnHeader({
  active,
  filtered,
  label,
  onClick,
}: {
  active: boolean;
  filtered: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <div className="lens-logs-column-head" role="columnheader">
      <span>{label}</span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={onClick}
        aria-label={`Filter ${label.toLowerCase()}`}
        className="lens-logs-column-filter-button"
        data-active={active || filtered}
        title={`Filter ${label.toLowerCase()}`}
      >
        <Filter className="lens-logs-button-icon" />
      </Button>
    </div>
  );
}

function LogLineRow({
  line,
  onSelectTrace,
}: {
  line: RuntimeLogLine;
  onSelectTrace?: (traceId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const level = normalizeLevel(line.level);
  const detailId = `lens-log-detail-${line.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const className =
    level === "error" ? "lens-logs-line lens-logs-line-error" : "lens-logs-line";
  const toggle = () => setExpanded((current) => !current);
  return (
    <div className="lens-logs-line-group" role="rowgroup">
      <div
        aria-controls={detailId}
        aria-expanded={expanded}
        className={className}
        data-expanded={expanded ? "true" : "false"}
        data-level={level}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          toggle();
        }}
        role="row"
        tabIndex={0}
        title={expanded ? "Collapse log row" : "Expand log row"}
      >
        <span className="lens-logs-line-source" role="gridcell">
          {line.source_id}
        </span>
        <span className="lens-logs-line-time" role="gridcell">
          {lineTime(line)}
        </span>
        <span className="lens-logs-line-level" data-level={level} role="gridcell">
          {line.level ?? "LOG"}
        </span>
        <span className="lens-logs-line-component" role="gridcell">
          {line.component ?? line.logger ?? "-"}
        </span>
        <span className="lens-logs-line-message" role="gridcell">
          {line.message}
          {line.trace_id && onSelectTrace && (
            <button
              type="button"
              className="lens-logs-trace-chip"
              title={`Filter by trace ${line.trace_id}`}
              onClick={(event) => {
                event.stopPropagation();
                onSelectTrace(line.trace_id!);
              }}
            >
              {line.trace_id}
            </button>
          )}
        </span>
      </div>
      {expanded && (
        <div
          className="lens-logs-line-detail-row"
          id={detailId}
          role="row"
        >
          <span className="lens-logs-line-detail" role="gridcell">
            <span className="lens-logs-line-detail-meta">
              raw
              {line.event ? ` event=${line.event}` : ""}
              {line.outcome ? ` outcome=${line.outcome}` : ""}
              {line.trace_id ? ` trace=${line.trace_id}` : ""}
              {typeof line.duration_ms === "number" ? ` duration=${line.duration_ms}ms` : ""}
              {line.session_id ? ` session=${line.session_id}` : ""}
              {line.agent_id ? ` agent=${line.agent_id}` : ""}
              {line.task_id ? ` task=${line.task_id}` : ""}
              {line.branch_id ? ` branch=${line.branch_id}` : ""}
            </span>
            <pre className="lens-logs-line-raw">{line.raw}</pre>
          </span>
        </div>
      )}
    </div>
  );
}

function SemanticHit({ hit }: { hit: RuntimeLogSemanticSearchHit }) {
  return (
    <div className="lens-logs-semantic-hit" role="rowgroup">
      <div className="lens-logs-semantic-head" role="row">
        <span role="gridcell">{hit.chunk.source_id}</span>
        <span role="gridcell">semantic</span>
        <span role="gridcell">{hit.distance.toFixed(3)}</span>
        <span role="gridcell">chunk</span>
        <pre className="lens-logs-semantic-text" role="gridcell">
          {hit.chunk.text}
        </pre>
      </div>
      {hit.lines.map((line) => (
        <LogLineRow key={line.id} line={line} />
      ))}
    </div>
  );
}

function StatusPill({
  capabilities,
}: {
  capabilities: LogIndexCapabilities | null;
}) {
  const state = capabilities?.driver_available ? "ready" : "offline";
  return (
    <span className="lens-logs-status-pill" data-state={state}>
      {state}
    </span>
  );
}

function semanticUnavailableReason(
  capabilities: LogIndexCapabilities | null | undefined,
): string | null {
  if (capabilities?.semantic_available) return null;
  return capabilities?.reason ?? "semantic log search is not configured";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatIngestSummary(result: {
  indexed_chunks: number;
  indexed_lines: number;
}): string {
  return `${result.indexed_lines} new lines / ${result.indexed_chunks} new chunks`;
}

function shortId(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id;
}

function normalizeLevel(level: string | null | undefined): string {
  const normalized = (level ?? "log").toLowerCase();
  if (normalized.includes("error") || normalized.includes("fatal")) return "error";
  if (normalized.includes("warn")) return "warn";
  if (normalized.includes("debug") || normalized.includes("trace")) return "debug";
  if (normalized.includes("info")) return "info";
  return "log";
}

function lineTime(line: RuntimeLogLine): string {
  return line.timestamp_text ?? line.sent_at ?? line.seen_at;
}

function buildSourceFilterOptions(
  sourceOptions: LogSourceInfo[],
  facetSources: string[],
): Array<{ label: string; value: string }> {
  const options = new Map<string, string>();
  for (const source of sourceOptions) {
    if (source.id === "all") continue;
    options.set(source.id, source.label || humanizeEnumToken(source.id, "Source"));
  }
  for (const source of facetSources) {
    if (source && source !== "all") options.set(source, options.get(source) ?? source);
  }
  return [...options.entries()].map(([value, label]) => ({ label, value }));
}

function buildLevelFilterOptions(
  facetLevels: string[],
  lines: RuntimeLogLine[],
): Array<{ label: string; value: string }> {
  const levels = new Set<string>();
  for (const level of facetLevels) {
    if (level) levels.add(level);
  }
  for (const level of COMMON_LEVELS) levels.add(level);
  for (const line of lines) {
    if (line.level) levels.add(line.level);
  }
  return [...levels].map((level) => ({ label: level, value: level }));
}

function requestQueryKey(mode: SearchMode, query: string): string {
  return mode === "semantic" ? query.trim() : query;
}

function buildFilterPayload(
  filters: LogFilterDraft,
): RuntimeLogColumnFilters | null {
  const payload: RuntimeLogColumnFilters = {};
  if (filters.sources.length > 0) payload.sources = filters.sources;
  if (filters.levels.length > 0) payload.levels = filters.levels;
  if (filters.components.length > 0) payload.components = filters.components;
  if (filters.agent.trim()) payload.agents = [filters.agent.trim()];
  if (filters.event.trim()) {
    const events = filters.event
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (events.length > 0) payload.events = events;
  }
  if (filters.trace_id.trim()) payload.trace_id = filters.trace_id.trim();
  if (filters.outcome.trim()) payload.outcomes = [filters.outcome.trim()];
  if (filters.time_from.trim()) payload.time_from = filters.time_from.trim();
  if (filters.time_to.trim()) payload.time_to = filters.time_to.trim();
  return Object.keys(payload).length > 0 ? payload : null;
}

function filterDraftKey(filters: LogFilterDraft): string {
  return filterPayloadKey(buildFilterPayload(filters));
}

function filterPayloadKey(filters: RuntimeLogColumnFilters | null): string {
  if (!filters) return "";
  return JSON.stringify({
    agents: [...(filters.agents ?? [])].sort(),
    components: [...(filters.components ?? [])].sort(),
    events: [...(filters.events ?? [])].sort(),
    levels: [...(filters.levels ?? [])].sort(),
    outcomes: [...(filters.outcomes ?? [])].sort(),
    sources: [...(filters.sources ?? [])].sort(),
    time_from: filters.time_from ?? "",
    time_to: filters.time_to ?? "",
    trace_id: filters.trace_id ?? "",
  });
}

function countFilters(filters: LogFilterDraft): number {
  return (
    filters.sources.length +
    filters.levels.length +
    filters.components.length +
    (filters.agent.trim() ? 1 : 0) +
    (filters.event.trim() ? 1 : 0) +
    (filters.trace_id.trim() ? 1 : 0) +
    (filters.outcome.trim() ? 1 : 0) +
    (filters.time_from.trim() ? 1 : 0) +
    (filters.time_to.trim() ? 1 : 0)
  );
}

function isColumnFiltered(
  filters: LogFilterDraft,
  key: ColumnFilterKey,
): boolean {
  if (key === "source") return filters.sources.length > 0;
  if (key === "level") return filters.levels.length > 0;
  if (key === "component") return filters.components.length > 0;
  return Boolean(filters.time_from.trim() || filters.time_to.trim());
}
