// Subscription utilization pill — replaces the scaffold count in the
// status bar when the active provider is on a known OAuth path.
// Clicking opens a popover with the per-bucket breakdown.

import { useCallback, useEffect, useRef, useState } from "react";
import { getSubscriptionUsage, type UsageResult } from "../lib/ipc";

interface Props {
  // Re-fetch when the running provider changes — usage is keyed off
  // the active profile's provider id on the Python side.
  providerKey: string;
  // Force-refresh signal: bump this to re-poll (e.g. after a turn
  // completes; usage changes per turn).
  refreshKey?: number;
}

const POLL_INTERVAL_MS = 60_000;

export function SubscriptionUsage({ providerKey, refreshKey }: Props) {
  const [usage, setUsage] = useState<UsageResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const u = await getSubscriptionUsage();
      setUsage(u);
    } catch (e) {
      console.warn("[usage] fetch failed", e);
      setUsage({
        available: false,
        provider: null,
        plan: null,
        buckets: [],
        extra: null,
        fetched_at: null,
        error: String(e),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  // Initial fetch + provider/refresh-key changes.
  useEffect(() => {
    refresh();
  }, [refresh, providerKey, refreshKey]);

  // Soft poll so the pill stays current without user action. 60s is
  // plenty — the upstream resolution is per-turn anyway.
  useEffect(() => {
    const id = window.setInterval(refresh, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [refresh]);

  // Close popover on outside click.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  // Hide entirely when the provider isn't on an OAuth path or fetch
  // hasn't returned anything actionable.
  if (!usage || !usage.available || usage.buckets.length === 0) {
    return null;
  }

  const summary = renderSummary(usage);

  return (
    <div className="usage-pill-wrap" ref={popoverRef}>
      <button
        type="button"
        className="usage-pill"
        onClick={() => setOpen((v) => !v)}
        title="Subscription utilization — click for breakdown"
        aria-expanded={open}
      >
        <span className="usage-pill-label">usage</span>
        <span className="usage-pill-value">{summary}</span>
      </button>
      {open && (
        <div className="usage-popover" role="dialog">
          <div className="usage-popover-head">
            <span className="cap">Subscription Usage</span>
            <span className="usage-popover-provider">{prettyProvider(usage.provider)}</span>
          </div>
          <div className="usage-popover-body">
            {usage.buckets.map((b) => (
              <div key={b.label} className="usage-row">
                <div className="usage-row-head">
                  <span className="usage-row-label">{b.label}</span>
                  <span className="usage-row-pct">
                    {b.utilization_pct === null ? "—" : `${formatPct(b.utilization_pct)}%`}
                  </span>
                </div>
                <div
                  className="usage-bar"
                  aria-label={`${b.label} ${b.utilization_pct ?? 0} percent`}
                >
                  <div
                    className="usage-bar-fill"
                    style={{ width: `${Math.min(100, Math.max(0, b.utilization_pct ?? 0))}%` }}
                    data-tone={
                      (b.utilization_pct ?? 0) >= 90
                        ? "high"
                        : (b.utilization_pct ?? 0) >= 60
                          ? "mid"
                          : "low"
                    }
                  />
                </div>
                {b.resets_at && (
                  <div className="usage-row-resets">
                    resets {formatResets(b.resets_at)}
                  </div>
                )}
              </div>
            ))}
            {usage.extra?.is_enabled && (
              <div className="usage-row usage-row-extra">
                <div className="usage-row-head">
                  <span className="usage-row-label">extra credits</span>
                  <span className="usage-row-pct">
                    {usage.extra.used_credits === null
                      ? "—"
                      : formatMoney(usage.extra.used_credits, usage.extra.currency)}
                    {usage.extra.monthly_limit != null && (
                      <>
                        {" / "}
                        {formatMoney(usage.extra.monthly_limit, usage.extra.currency)}
                      </>
                    )}
                  </span>
                </div>
              </div>
            )}
          </div>
          <div className="usage-popover-foot">
            <button
              type="button"
              className="usage-refresh"
              onClick={refresh}
              disabled={loading}
            >
              {loading ? "refreshing…" : "refresh"}
            </button>
            {usage.fetched_at && (
              <span className="usage-fetched">{formatFetched(usage.fetched_at)}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function formatPct(pct: number): string {
  if (pct >= 10) return Math.round(pct).toString();
  return pct.toFixed(1);
}

function renderSummary(u: UsageResult): React.ReactNode {
  // Compact at-a-glance: "W: 70% S: 4%" — week + session percentages
  // side by side, each colored by its own utilization tone (green
  // → yellow → red). Picks the longest-window bucket as W and
  // shortest as S, regardless of provider, so claude / codex / gemini
  // all collapse to the same shape.
  if (u.buckets.length === 0) return <>—</>;

  const session = u.buckets.find(matchesShort) ?? null;
  const week = u.buckets.find(matchesLong) ?? null;

  if (!session && !week) {
    const top = [...u.buckets].sort(
      (a, b) => (b.utilization_pct ?? 0) - (a.utilization_pct ?? 0),
    )[0];
    if (!top) return <>—</>;
    if (top.utilization_pct === null) return <>{top.label}</>;
    return (
      <>
        {shortBucketKey(top.label)}:{" "}
        <PctSpan pct={top.utilization_pct} />
      </>
    );
  }

  const parts: React.ReactNode[] = [];
  if (week) {
    parts.push(
      <span key="w">
        W: <PctSpan pct={week.utilization_pct} />
      </span>,
    );
  }
  if (session) {
    parts.push(
      <span key="s">
        S: <PctSpan pct={session.utilization_pct} />
      </span>,
    );
  }
  return (
    <>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && " "}
          {p}
        </span>
      ))}
    </>
  );
}

function PctSpan({ pct }: { pct: number | null }) {
  if (pct === null) return <>—</>;
  return (
    <span className="usage-pct" data-tone={toneFor(pct)}>
      {formatPct(pct)}%
    </span>
  );
}

function toneFor(pct: number): "low" | "mid" | "high" {
  if (pct >= 90) return "high";
  if (pct >= 60) return "mid";
  return "low";
}

function matchesShort(b: { label: string }): boolean {
  // 5-hour / Session window across all providers.
  const l = b.label.toLowerCase();
  return l.includes("session") || l.includes("5-hour") || l.includes("5 hour");
}

function matchesLong(b: { label: string }): boolean {
  // 7-day / Weekly window — "Current week (all models)" for claude,
  // "Weekly" for codex, "Weekly" for gemini. Excludes per-model
  // 7-day buckets (Sonnet only / Opus only / OAuth apps) so the pill
  // shows the aggregate, not a single sub-model bucket.
  const l = b.label.toLowerCase();
  if (l.includes("opus") || l.includes("sonnet") || l.includes("oauth apps")) {
    return false;
  }
  return l.includes("all models") || l === "weekly (7-day)" || l.startsWith("weekly");
}

function shortBucketKey(label: string): string {
  const l = label.toLowerCase();
  if (l.includes("session") || l.includes("5-hour")) return "S";
  if (l.includes("week") || l.includes("weekly") || l.includes("7-day")) return "W";
  return label;
}

function prettyProvider(p: string | null): string {
  switch (p) {
    case "anthropic-oauth":
      return "Claude Code login";
    case "codex-oauth":
      return "Codex login";
    case "gemini-oauth":
      return "Gemini CLI login";
    default:
      return p ?? "";
  }
}

function formatResets(iso: string): string {
  try {
    const d = new Date(iso);
    const diffMs = d.getTime() - Date.now();
    if (diffMs <= 0) return "now";
    const mins = Math.round(diffMs / 60_000);
    if (mins < 60) return `in ${mins}m`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `in ${hours}h`;
    const days = Math.round(hours / 24);
    return `in ${days}d`;
  } catch {
    return iso;
  }
}

function formatMoney(amount: number, currency: string | null): string {
  const sym = currency === "USD" ? "$" : currency ? `${currency} ` : "";
  return `${sym}${amount.toFixed(2)}`;
}

function formatFetched(iso: string): string {
  try {
    const d = new Date(iso);
    const secs = Math.round((Date.now() - d.getTime()) / 1000);
    if (secs < 60) return `${secs}s ago`;
    const mins = Math.round(secs / 60);
    return `${mins}m ago`;
  } catch {
    return "";
  }
}
