import {
  ACTIVE_LOCAL_STREAMS,
  appendNdjsonEntries,
  facetsLocalStreams,
  listLocalStreamSources,
  searchLocalStreams,
  windowLocalStream,
} from "./localStreams";
import {
  facetsNexusLogsDb,
  NEXUS_SOURCE_ID,
  nexusSourceInfo,
  queryNexusLogsDb,
  resolveNexusLogsDbPath,
  windowNexusLogsDb,
  type LogColumnFilters,
  type LogFacetResult,
  type LogLineRecord,
} from "./nexusLogsDb";

export { resolveNexusLogsDbPath } from "./nexusLogsDb";

export interface CoreLogsService {
  handles(command: string): boolean;
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
}

const HANDLED_COMMANDS = new Set([
  "logs.sources",
  "logs.ingest",
  "logs.append_interactions",
  "logs.append_data",
  "logs.append_renderer_events",
  "logs.append_nexus_events",
  "logs.append_perf_marks",
  "logs.search",
  "logs.semantic_search",
  "logs.facets",
  "logs.window",
]);

function mergeFacets(a: LogFacetResult, b: LogFacetResult): LogFacetResult {
  const union = (x: string[], y: string[]) => [...new Set([...x, ...y])].sort();
  const minTime =
    a.min_time && b.min_time ? (a.min_time < b.min_time ? a.min_time : b.min_time) : (a.min_time ?? b.min_time);
  const maxTime =
    a.max_time && b.max_time ? (a.max_time > b.max_time ? a.max_time : b.max_time) : (a.max_time ?? b.max_time);
  return {
    sources: union(a.sources, b.sources),
    levels: union(a.levels, b.levels),
    components: union(a.components, b.components),
    agents: union(a.agents, b.agents),
    events: union(a.events, b.events),
    outcomes: union(a.outcomes, b.outcomes),
    min_time: minTime,
    max_time: maxTime,
  };
}

export function createCoreLogsService(options: {
  logsRoot: string;
  nexusHome?: string;
}): CoreLogsService {
  const dbPath = () => resolveNexusLogsDbPath(options.nexusHome);

  return {
    handles(command: string): boolean {
      return HANDLED_COMMANDS.has(command);
    },

    async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
      switch (command) {
        case "logs.sources":
          return {
            sources: [nexusSourceInfo(dbPath()), ...listLocalStreamSources(options.logsRoot)],
          };

        case "logs.ingest":
          // Nexus logs.db and local NDJSON streams are queried live without a separate Python index.
          return { ingested_lines: 0, total_lines: 0, sources_ingested: [NEXUS_SOURCE_ID, ...ACTIVE_LOCAL_STREAMS.map((s) => s.id)] };

        case "logs.append_interactions":
          return appendNdjsonEntries(
            options.logsRoot,
            "lens-interactions.ndjson",
            Array.isArray(args.entries) ? args.entries : [],
            { stripText: true },
          );

        case "logs.append_data":
          return appendNdjsonEntries(
            options.logsRoot,
            "lens-data.ndjson",
            Array.isArray(args.entries) ? args.entries : [],
          );

        case "logs.append_renderer_events":
          return appendNdjsonEntries(
            options.logsRoot,
            "lens-renderer.ndjson",
            Array.isArray(args.entries) ? args.entries : [],
          );

        case "logs.append_nexus_events":
          return appendNdjsonEntries(
            options.logsRoot,
            "lens-nexus.ndjson",
            Array.isArray(args.entries) ? args.entries : [],
          );

        case "logs.append_perf_marks":
          return appendNdjsonEntries(
            options.logsRoot,
            "perf-marks.jsonl",
            Array.isArray(args.entries) ? args.entries : [],
          );

        case "logs.search": {
          const filters = (args.filters as LogColumnFilters | null | undefined) ?? null;
          const explicitSource = typeof args.source === "string" && args.source.trim() ? args.source.trim() : null;
          const requestedSources = filters?.sources?.length
            ? filters.sources
            : explicitSource
              ? [explicitSource]
              : null;
          const wantNexus = !requestedSources || requestedSources.includes(NEXUS_SOURCE_ID);
          const localIds = requestedSources
            ? requestedSources.filter((s) => s !== NEXUS_SOURCE_ID)
            : ACTIVE_LOCAL_STREAMS.map((s) => s.id);
          const limit = typeof args.limit === "number" ? args.limit : 200;

          const allLines: LogLineRecord[] = [];
          let truncated = false;
          let error: string | null = null;

          if (wantNexus) {
            const res = queryNexusLogsDb({
              dbPath: dbPath(),
              pattern: typeof args.pattern === "string" ? args.pattern : "",
              flags: typeof args.flags === "string" ? args.flags : "",
              session_id: (args.session_id as string | null | undefined) ?? null,
              scope: (args.scope as string | null | undefined) ?? null,
              since: (args.since as string | null | undefined) ?? null,
              limit,
              filters,
            });
            allLines.push(...res.lines);
            truncated = truncated || res.truncated;
            if (res.error) error = res.error;
          }

          if (localIds.length > 0) {
            const res = searchLocalStreams({
              logsRoot: options.logsRoot,
              sourceIds: localIds,
              pattern: typeof args.pattern === "string" ? args.pattern : "",
              flags: typeof args.flags === "string" ? args.flags : "",
              session_id: (args.session_id as string | null | undefined) ?? null,
              scope: (args.scope as string | null | undefined) ?? null,
              since: (args.since as string | null | undefined) ?? null,
              limit,
              filters,
            });
            allLines.push(...res.lines);
            truncated = truncated || res.truncated;
            if (res.error && !error) error = res.error;
          }

          allLines.sort((a, b) => (a.timestamp_sort ?? "").localeCompare(b.timestamp_sort ?? ""));
          const finalTruncated = truncated || allLines.length > limit;
          const lines = allLines.length > limit ? allLines.slice(allLines.length - limit) : allLines;
          return {
            lines,
            truncated: finalTruncated,
            error,
            capabilities: { sqlite_vec: false, fts5: true, embedding_model: null },
          };
        }

        case "logs.semantic_search":
          return {
            hits: [],
            capabilities: { sqlite_vec: false, fts5: true, embedding_model: null },
            unavailable_reason: "Semantic log search moved out of Python to pact-vector-search.",
          };

        case "logs.facets": {
          const nexus = facetsNexusLogsDb({
            dbPath: dbPath(),
            session_id: (args.session_id as string | null | undefined) ?? null,
            scope: (args.scope as string | null | undefined) ?? null,
          });
          const local = facetsLocalStreams(options.logsRoot);
          return mergeFacets(nexus, local);
        }

        case "logs.window": {
          const sourceId = String(args.source_id ?? "");
          const lineNumber = Number(args.line_number ?? 1);
          const before = typeof args.before === "number" ? args.before : 25;
          const after = typeof args.after === "number" ? args.after : 25;
          if (sourceId === NEXUS_SOURCE_ID) {
            return windowNexusLogsDb({ dbPath: dbPath(), line_number: lineNumber, before, after });
          }
          return windowLocalStream({ logsRoot: options.logsRoot, source_id: sourceId, line_number: lineNumber, before, after });
        }

        default:
          throw new Error(`Unsupported core logs command: ${command}`);
      }
    },
  };
}
