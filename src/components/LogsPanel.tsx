// Logs panel — bottom drawer. Subscribes to "log" events from the Python
// runtime, keeps a circular buffer, supports level filter and pause.

import { useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

interface LogRecord {
  ts: number;        // epoch ms
  level: string;     // "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL"
  logger: string;    // logger name
  message: string;
}

const LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR"] as const;
const LEVEL_PRIORITY: Record<string, number> = {
  DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40, CRITICAL: 50,
};

const MAX_RECORDS = 1000;

export function LogsPanel() {
  const [records, setRecords] = useState<LogRecord[]>([]);
  const [minLevel, setMinLevel] = useState<string>("INFO");
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState("");
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    listen<LogRecord>("log", (event) => {
      if (pausedRef.current) return;
      setRecords((prev) => {
        const next = [...prev, event.payload];
        return next.length > MAX_RECORDS ? next.slice(-MAX_RECORDS) : next;
      });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  // Auto-scroll to bottom unless the user scrolled up
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [records]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 32;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
  };

  const visible = useMemo(() => {
    const minPri = LEVEL_PRIORITY[minLevel] ?? 20;
    const f = filter.trim().toLowerCase();
    return records.filter((r) => {
      if ((LEVEL_PRIORITY[r.level] ?? 20) < minPri) return false;
      if (!f) return true;
      return (
        r.message.toLowerCase().includes(f) || r.logger.toLowerCase().includes(f)
      );
    });
  }, [records, minLevel, filter]);

  return (
    <div className="logs">
      <header className="pane-head logs-head">
        <span className="cap">Logs</span>
        <div className="logs-controls">
          <select
            className="logs-level"
            value={minLevel}
            onChange={(e) => setMinLevel(e.target.value)}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
          <input
            className="logs-filter"
            placeholder="filter…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button
            className="ghost logs-btn"
            onClick={() => setPaused((p) => !p)}
            title={paused ? "Resume" : "Pause"}
          >
            {paused ? "▶" : "⏸"}
          </button>
          <button
            className="ghost logs-btn"
            onClick={() => setRecords([])}
            title="Clear"
          >
            ✕
          </button>
          <span className="cap pane-count">
            {visible.length}/{records.length}
          </span>
        </div>
      </header>

      <div className="logs-body" ref={scrollRef} onScroll={onScroll}>
        {visible.length === 0 ? (
          <div className="muted logs-empty">
            {records.length === 0
              ? "No log records yet."
              : "Filtered out — adjust level or filter."}
          </div>
        ) : (
          visible.map((r, i) => <LogRow key={i} r={r} />)
        )}
      </div>
    </div>
  );
}

function LogRow({ r }: { r: LogRecord }) {
  const ts = new Date(r.ts).toISOString().slice(11, 19);
  return (
    <div className={`logs-row logs-row-${r.level.toLowerCase()}`}>
      <span className="logs-ts">{ts}</span>
      <span className="logs-level-tag">{r.level}</span>
      <span className="logs-logger">{r.logger}</span>
      <span className="logs-msg">{r.message}</span>
    </div>
  );
}
