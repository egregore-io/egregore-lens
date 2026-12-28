/** What an agent used: tokens, its account, its messages. All of it is seen in one go; the two drawings give way. */
import { BarFill } from "@/ui/design/motion/Rolls";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AnalyticsWindow } from "@/runtime";
import { LineFigure, type LineSheet } from "@/ui/design/primitives";
import { activeTimeValue, formatCount, formatPercent, formatTokens, formatUsd } from "@/ui/features/analytics/analyticsFormat";
import { localTimezone, useAnalyticsApi, useAnalyticsQuery } from "@/ui/features/analytics/useAnalytics";
import type { AgentAllowanceWindowFact } from "./agentSessionFacts";
import { useAgentActivityFact } from "./agentActivityStore";
import type { NexusUi } from "./runtime";

export const USE_RANGES: readonly Readonly<{ id: AnalyticsWindow; label: string }>[] = [
  { id: "24h", label: "1 day" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "90d", label: "90 days" },
];

const STRANDS = 9;
/** Below the wave stand the days. */
const DAYS_HEIGHT = 19;

type Hour = Readonly<{ start: string; count: number }>;

/** One line for each strand; the busier the hour, the wider they swing, and the older, the fainter. */
function drawActivity({ ctx, width, height, time, ink }: LineSheet, counts: readonly number[]) {
  const wave = height - DAYS_HEIGHT;
  if (!counts.length || wave <= 0) return;
  const most = Math.max(1, ...counts);
  const middle = wave / 2;
  const between = (place: number) => {
    const at = Math.max(0, Math.min(counts.length - 1, place));
    const hour = Math.floor(at);
    const part = at - hour;
    const before = counts[hour] ?? 0;
    return before + ((counts[hour + 1] ?? before) - before) * part * part * (3 - 2 * part);
  };
  const steps = Array.from({ length: Math.floor(width / 1.5) + 1 }, (_, step) => {
    const x = step * 1.5;
    return { x, swing: (0.03 + (0.97 * between((x / width) * counts.length - 0.5)) / most) * Math.max(1, middle - 3) };
  });
  const fade = ctx.createLinearGradient(0, 0, width, 0);
  fade.addColorStop(0, `color-mix(in srgb, ${ink} 30%, transparent)`);
  fade.addColorStop(1, ink);
  ctx.strokeStyle = fade;
  for (let strand = 0; strand < STRANDS; strand += 1) {
    const place = strand / (STRANDS - 1);
    ctx.globalAlpha = 0.9 * (1 - place * 0.72);
    ctx.lineWidth = strand ? 0.75 : 1.15;
    ctx.beginPath();
    for (const { x, swing } of steps) ctx.lineTo(x, middle + swing * (1 - place * 0.84) * Math.sin(x * 0.16 + place * 1.5 - time * 0.35));
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** Where a day begins, and what one calls it. The first is left out when hardly any of it is shown. */
export function activityDays(hours: readonly Hour[], now = Date.now()): readonly Readonly<{ hour: number; name: string }>[] {
  const day = (at: number) => new Date(at).setHours(0, 0, 0, 0);
  const began = hours.map(({ start }) => day(Date.parse(start)));
  return hours.flatMap((_, hour) => {
    const at = began[hour]!;
    if (Number.isNaN(at) || (hour > 0 && at === began[hour - 1])) return [];
    if (hour === 0 && began.filter((other) => other === at).length < 7) return [];
    const back = Math.round((day(now) - at) / 86_400_000);
    return [{ hour, name: back === 0 ? "Today" : back === 1 ? "Yesterday" : new Date(at).toLocaleDateString(undefined, { weekday: "long" }) }];
  });
}

function Activity({ hours }: { hours: readonly Hour[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 324, height: 96 });
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      const { clientWidth: width, clientHeight: height } = element;
      setSize((before) => (before.width === width && before.height === height ? before : { width, height }));
    });
    sizes.observe(element);
    return () => sizes.disconnect();
  }, []);
  const total = hours.reduce((sum, { count }) => sum + count, 0);
  const counts = useMemo(() => hours.map(({ count }) => count), [hours]);
  const days = useMemo(() => activityDays(hours), [hours]);
  const place = (hour: number) => (hour / Math.max(1, hours.length)) * size.width;
  // The same numbers come again as another list with every message.
  const same = counts.join();
  const draw = useMemo(() => {
    const drawn = same ? same.split(",").map(Number) : [];
    return (sheet: LineSheet) => drawActivity(sheet, drawn);
  }, [same]);
  return (
    <div className="nx-brief-activity">
      <p>
        <b>{formatCount(total)} {total === 1 ? "message" : "messages"}</b> in the last {hours.length} hours
      </p>
      <div ref={box}>
        <svg viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden="true">
          {days.map(({ hour, name }) => (
            <g key={hour}>
              {hour ? <line x1={place(hour) - 4} x2={place(hour) - 4} y1="0" y2={size.height - 4} /> : null}
              <text x={place(hour)} y={size.height - 4}>{name}</text>
            </g>
          ))}
        </svg>
        <LineFigure draw={draw} label={`${total} messages in the last ${hours.length} hours`} />
      </div>
    </div>
  );
}

function Tokens({ agentId, range }: { agentId: string; range: AnalyticsWindow }) {
  const api = useAnalyticsApi();
  const timezone = useMemo(localTimezone, []);
  const args = { agentId, window: range, timezone };
  const usage = useAnalyticsQuery(api, "agentUsage:" + JSON.stringify(args), (now) => now.agentUsage(args));
  const data = usage.data;
  if (!api) return <p className="nx-brief-note">Use is not available right now.</p>;
  if (!data) return <p className="nx-brief-note">{usage.status === "error" ? "Use could not be read." : "Reading use…"}</p>;
  if (!data.sources.nexusLogsDbAvailable && !data.sources.harnessUsageAvailable) {
    return <p className="nx-brief-note">Nexus does not report the use of this agent.</p>;
  }
  const { totals } = data;
  const read = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;
  const most = Math.max(1, ...data.series.map(({ totalTokens }) => totalTokens));
  const numbers: readonly (readonly [string, string])[] = [
    ["In", formatTokens(totals.inputTokens)],
    ["Out", formatTokens(totals.outputTokens)],
    ["From cache", read ? formatPercent((totals.cacheReadTokens / read) * 100) : "—"],
    ["Requests", formatCount(totals.requests)],
    ["At work", activeTimeValue(totals)],
    ["Would cost", formatUsd(totals.costUsd)],
  ];
  return (
    <>
      <div className="nx-brief-token-bars" role="img" aria-label={`${formatTokens(totals.totalTokens)} tokens`}>
        {data.series.map((bucket, index) => (
          <i key={index} style={{ height: `${Math.max(2, (bucket.totalTokens / most) * 100)}%` }} />
        ))}
      </div>
      <dl className="nx-brief-numbers">
        {numbers.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export function AgentBriefUse({ ui, agentId, remote, range, accountName, windows }: {
  ui: NexusUi;
  agentId: string | null;
  remote: boolean;
  range: AnalyticsWindow;
  /** The account the running session is on. */
  accountName: string;
  windows: readonly AgentAllowanceWindowFact[];
}) {
  const activity = useAgentActivityFact(ui, agentId, { remote });
  return (
    <div className="nx-brief-use">
      {agentId ? <Tokens agentId={agentId} range={range} /> : null}
      <h3 className="nx-brief-group-title">
        The account <span>{accountName}</span>
      </h3>
      {windows.length ? (
        windows.map((one) => (
          <div key={one.label} className="nx-brief-window">
            <span>{one.label}</span>
            <span className="nx-brief-bar">
              <BarFill percent={one.percentLeft} data-low={one.percentLeft < 10 ? "true" : undefined} />
            </span>
            <b>{one.percentLeft}% left</b>
          </div>
        ))
      ) : (
        <p className="nx-brief-note">No limit reported.</p>
      )}
      {activity.points.length ? (
        <>
          <h3 className="nx-brief-group-title">Messages in {activity.points.length} hours</h3>
          <Activity hours={activity.points} />
        </>
      ) : null}
    </div>
  );
}
