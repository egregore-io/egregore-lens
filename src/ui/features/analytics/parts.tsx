import type { ReactNode } from "react";
import { Check, ChevronRight, CircleMinus, CircleX, TriangleAlert } from "lucide-react";
import type { AnalyticsSourcesInfo } from "@/runtime";
import { formatTokens, formatUsd, sourceFlags, type StatusTone } from "./analyticsFormat";
import { SegmentBar } from "./charts";
import { isSupportedWindow, UNSUPPORTED_WINDOW_NOTE, WINDOW_CHOICES, type WindowChoice } from "./useAnalytics";

const STATUS_ICON = { good: Check, warn: TriangleAlert, bad: CircleX, none: CircleMinus } as const;

/** Status badge: icon and label, never colour alone. */
export function StatusPill({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  const Icon = STATUS_ICON[tone];
  return (
    <span className="lens-an-status" data-tone={tone}>
      <Icon aria-hidden="true" />
      {children}
    </span>
  );
}

export function LinkButton({ children, onClick, label }: { children: ReactNode; onClick: () => void; label?: string }) {
  return (
    <button type="button" className="lens-an-link" onClick={onClick} aria-label={label}>
      {children}
      <ChevronRight aria-hidden="true" />
    </button>
  );
}

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  label: string;
  options: ReadonlyArray<{ id: T; label: string; disabled?: boolean; title?: string }>;
  value: T;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div className={"lens-an-seg" + (className ? " " + className : "")} role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={option.id === value}
          disabled={option.disabled}
          title={option.title}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** 24h / 7d / 30d / 90d. An unsupported choice stays visible and disabled. */
export function WindowSegmented({
  value,
  onChange,
  className,
}: {
  value: WindowChoice["id"];
  onChange: (value: WindowChoice["id"]) => void;
  className?: string;
}) {
  return (
    <Segmented
      label="Range"
      className={className}
      value={value}
      onChange={(id) => {
        if (isSupportedWindow(id)) onChange(id);
      }}
      options={WINDOW_CHOICES.map((choice) => ({
        id: choice.id,
        label: choice.label,
        disabled: !choice.supported,
        title: choice.supported ? undefined : UNSUPPORTED_WINDOW_NOTE,
      }))}
    />
  );
}

export function SourcesLine({ sources }: { sources: AnalyticsSourcesInfo }) {
  return (
    <div className="lens-an-sources" aria-label="Sources">
      <b>Sources</b>
      {sourceFlags(sources).map((flag) => (
        <span key={flag.key} data-available={flag.available ? "true" : "false"}>
          {flag.available ? flag.label : `${flag.label} unavailable`}
        </span>
      ))}
      {sources.truncated ? (
        <span data-available="partial" title={`${sources.scannedEvents.toLocaleString("en-US")} events read`}>
          Partial scan
        </span>
      ) : null}
    </div>
  );
}

export type RankRow = {
  id: string;
  name: string;
  sub?: ReactNode;
  tokens: number;
  /** Second column: request count or an active-time string. */
  second: string;
  cost: number | null;
  parts?: Array<{ value: number; color: string; title?: string }>;
  unattributed?: boolean;
  title?: string;
};

export function RankTable({
  rows,
  secondLabel,
  compact = false,
}: {
  rows: RankRow[];
  secondLabel: string;
  compact?: boolean;
}) {
  const max = Math.max(1, ...rows.map((r) => r.tokens));
  return (
    <div className="lens-an-rank" data-compact={compact ? "true" : undefined}>
      {!compact ? (
        <div className="lens-an-rank-head" aria-hidden="true">
          <span>Name</span>
          <span>Share</span>
          <span className="lens-an-num">Tokens</span>
          <span className="lens-an-num">{secondLabel}</span>
          <span className="lens-an-num">Est. cost</span>
        </div>
      ) : null}
      {rows.map((row) => {
        const width = (100 * row.tokens) / max;
        const bar = (
          <SegmentBar
            widthPct={width}
            height={8}
            parts={row.parts ?? [{ value: Math.max(row.tokens, 1), color: "var(--lens-chart-1)" }]}
          />
        );
        return compact ? (
          <div className="lens-an-rank-row" key={row.id} title={row.title} data-testid="an-rank-row">
            <div className="lens-an-rank-name">
              <span>{row.name}</span>
            </div>
            <div className="lens-an-rank-bar">{bar}</div>
            <span className="lens-an-num lens-an-cost">{formatUsd(row.cost)}</span>
          </div>
        ) : (
          <div
            className="lens-an-rank-row"
            key={row.id}
            title={row.title}
            data-unattributed={row.unattributed ? "true" : undefined}
            data-testid="an-rank-row"
          >
            <div className="lens-an-rank-name">
              <span>{row.name}</span>
              {row.sub ? <small>{row.sub}</small> : null}
            </div>
            <div className="lens-an-rank-bar">{bar}</div>
            <span className="lens-an-num lens-an-rank-t">{formatTokens(row.tokens)}</span>
            <span className="lens-an-num lens-an-rank-s">{row.second}</span>
            <span className="lens-an-num lens-an-cost">{formatUsd(row.cost)}</span>
            <span className="lens-an-rank-meta">
              {formatTokens(row.tokens)} tokens · {row.second} {secondLabel.toLowerCase()}
            </span>
          </div>
        );
      })}
    </div>
  );
}
