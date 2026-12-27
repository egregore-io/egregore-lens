import { useCallback, useEffect, useState } from "react";
import { Archive, ArrowUpRight, Pause, Play, RotateCcw, Sparkles } from "lucide-react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { Button, Input } from "@/ui/design/primitives";
import {
  getActionDedupeSweepSchedule,
  listArchivedActionItems,
  restoreActionItem,
  runActionDedupeSweep,
  setActionDedupeSweepSchedule,
  useOpenTaskTabOptional,
} from "@/ui/extensions/host";
import type { ActionDedupeSweepResult, ActionDedupeSweepSchedule } from "@/runtime/types/projects";
import { normalizeActionItem, type ActionItem } from "./actionBoardModel";
import { backendRefusalText, refreshActionBoardItems } from "./actionBoardStore";
import { openTicket } from "./actionBoardTicketOpen";
import { wordOf } from "@/lib/boardWord";

export function ActionBoardArchived({
  scope,
  projectName,
}: {
  scope: string | null;
  projectName?: string;
}) {
  const word = wordOf(scope);
  const [items, setItems] = useState<ActionItem[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [sweeping, setSweeping] = useState(false);
  const [schedule, setSchedule] = useState<ActionDedupeSweepSchedule | null>(null);
  const [togglingSchedule, setTogglingSchedule] = useState(false);
  const [sweepNotice, setSweepNotice] = useState<string>("");
  const [error, setError] = useState<string>("");
  const openTab = useOpenTaskTabOptional();

  const loadSchedule = useCallback(async () => {
    try {
      const sched = await getActionDedupeSweepSchedule();
      setSchedule(sched);
    } catch {
      // Keep default paused UI if backend schedule lookup is unavailable.
    }
  }, []);

  useEffect(() => {
    void loadSchedule();
  }, [loadSchedule]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await listArchivedActionItems({
        project_id: scope || null,
        query: query.trim(),
      });
      const normalized = (res.items || [])
        .map((raw) => normalizeActionItem(raw))
        .filter((it): it is ActionItem => it !== null);
      setItems(normalized);
    } catch (err) {
      setError(backendRefusalText(err));
    } finally {
      setLoading(false);
    }
  }, [scope, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    const onRefresh = () => {
      void load();
    };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onRefresh);
    return () => window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onRefresh);
  }, [load]);

  const handleRestore = async (item: ActionItem) => {
    setRestoringId(item.id);
    setError("");
    try {
      await restoreActionItem({ id: item.id, actor: "user", note: "Restored from Archived view" });
      await refreshActionBoardItems();
      await load();
    } catch (err) {
      setError(backendRefusalText(err));
    } finally {
      setRestoringId(null);
    }
  };

  const handleSweep = async () => {
    setSweeping(true);
    setError("");
    setSweepNotice("");
    try {
      const result: ActionDedupeSweepResult = await runActionDedupeSweep({
        project_id: scope || null,
        dry_run: false,
        max_open: 5,
        actor: "user",
      });
      if (result.decisions_created > 0) {
        setSweepNotice(
          `Scanned ${result.scanned_count} open ${word}s: found ${result.clusters_found} cluster${result.clusters_found === 1 ? "" : "s"}, opened ${result.decisions_created} Decision card${result.decisions_created === 1 ? "" : "s"} in Decisions (${result.mode === "hybrid" ? "semantic + lexical" : "lexical fallback"}).`,
        );
      } else if (result.clusters_found > 0) {
        setSweepNotice(
          `Scanned ${result.scanned_count} open ${word}s: ${result.clusters_found} cluster${result.clusters_found === 1 ? "" : "s"} already tracked or capped (${result.open_dedupe_decisions} open in Decisions).`,
        );
      } else {
        setSweepNotice(`Scanned ${result.scanned_count} open ${word}s: no likely duplicate clusters found.`);
      }
      await loadSchedule();
    } catch (err) {
      setError(backendRefusalText(err));
    } finally {
      setSweeping(false);
    }
  };

  const handleToggleSchedule = async () => {
    const currentlyPaused = schedule?.paused ?? true;
    setTogglingSchedule(true);
    setError("");
    try {
      const updated = await setActionDedupeSweepSchedule({
        paused: !currentlyPaused,
        actor: "user",
      });
      setSchedule(updated);
      setSweepNotice(
        updated.paused
          ? "Weekly duplicate sweep paused. You can still run sweeps manually anytime."
          : "Weekly duplicate sweep resumed.",
      );
    } catch (err) {
      setError(backendRefusalText(err));
    } finally {
      setTogglingSchedule(false);
    }
  };

  const openRefOrId = (id: string, ref?: string | null) => {
    if (openTicket(id, "rail") === "fallback" && ref) {
      openTab?.(ref);
    }
  };

  return (
    <section className="lens-board-archived" aria-label={`Archived ${word}s`} style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
      <header style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Archive size={16} aria-hidden="true" />
          <strong>Archived{projectName ? ` · ${projectName}` : ""}</strong>
          <span style={{ opacity: 0.7, fontSize: 12 }}>
            {items.length} {word}{items.length === 1 ? "" : "s"} · hidden from active columns, full history preserved
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Input
            aria-label={`Search archived ${word}s`}
            placeholder={`Search archived ${word}s…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ width: 220 }}
          />
          <span
            data-testid="dedupe-sweep-schedule-status"
            style={{
              fontSize: 12,
              opacity: 0.85,
              padding: "2px 8px",
              borderRadius: 999,
              border: "1px solid var(--lens-border-subtle, rgba(128,128,128,0.3))",
              background: "var(--lens-bg-secondary, rgba(128,128,128,0.12))",
            }}
          >
            Weekly sweep: {(schedule?.paused ?? true) ? "Paused" : "Active"}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={togglingSchedule}
            onClick={() => void handleToggleSchedule()}
          >
            {(schedule?.paused ?? true) ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
            {togglingSchedule
              ? "Updating…"
              : (schedule?.paused ?? true)
                ? "Resume weekly sweep"
                : "Pause weekly sweep"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={sweeping} onClick={() => void handleSweep()}>
            <Sparkles size={14} aria-hidden="true" />
            {sweeping ? "Scanning…" : "Run sweep now"}
          </Button>
        </div>
      </header>

      {sweepNotice && (
        <div role="status" style={{ padding: "8px 12px", borderRadius: 6, background: "var(--lens-bg-secondary, rgba(128,128,128,0.12))", fontSize: 13 }}>
          {sweepNotice}
        </div>
      )}
      {error && (
        <div role="alert" style={{ padding: "8px 12px", borderRadius: 6, color: "var(--lens-danger, #e5534b)", fontSize: 13 }}>
          {error}
        </div>
      )}

      {loading && items.length === 0 ? (
        <p style={{ opacity: 0.7, fontSize: 13 }}>Loading archived {word}s…</p>
      ) : items.length === 0 ? (
        <p style={{ opacity: 0.7, fontSize: 13 }}>
          {query.trim() ? `No archived ${word}s match your search.` : `No archived ${word}s yet. Merged or superseded ${word}s appear here with full history intact.`}
        </p>
      ) : (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 8 }}>
          {items.map((item) => (
            <li
              key={item.id}
              style={{
                display: "flex",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 12,
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--lens-border-subtle, rgba(128,128,128,0.22))",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {item.ref && (
                    <button
                      type="button"
                      onClick={() => openRefOrId(item.id, item.ref)}
                      style={{ fontWeight: 600, background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit", textDecoration: "underline" }}
                    >
                      {item.ref}
                    </button>
                  )}
                  <span style={{ fontWeight: 500 }}>{item.title}</span>
                  {item.canonicalItemId && (
                    <button
                      type="button"
                      onClick={() => openRefOrId(item.canonicalItemId!, item.canonicalItemRef)}
                      title={`Open canonical ${word}`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 3,
                        fontSize: 12,
                        padding: "1px 6px",
                        borderRadius: 4,
                        border: "1px solid var(--lens-border-subtle, rgba(128,128,128,0.3))",
                        background: "transparent",
                        cursor: "pointer",
                        color: "inherit",
                      }}
                    >
                      Canonical {item.canonicalItemRef || item.canonicalItemId}
                      <ArrowUpRight size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {item.archiveReason && (
                  <div style={{ fontSize: 12, opacity: 0.85 }}>{item.archiveReason}</div>
                )}
                <div style={{ fontSize: 11, opacity: 0.65 }}>
                  {item.archivedAt ? `Archived ${new Date(item.archivedAt).toLocaleString()}` : "Archived"}
                  {item.archivedBy ? ` by ${item.archivedBy}` : ""}
                  {item.updateCount ? ` · ${item.updateCount} update${item.updateCount === 1 ? "" : "s"} preserved` : ""}
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={restoringId === item.id}
                onClick={() => void handleRestore(item)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                {restoringId === item.id ? "Restoring…" : "Restore"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
