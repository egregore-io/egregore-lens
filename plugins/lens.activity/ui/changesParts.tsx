import { useMemo } from "react";
import { Identicon } from "@lens/plugin";
import type { ChangeAgent, ChangeBuild, ChangeProof, ChangeSummary } from "./changesStore";

export function MakerFace({
  name,
  seed,
  small = false,
}: {
  name: string;
  seed?: string;
  small?: boolean;
}) {
  if (!name || name === "?") {
    return (
      <span
        className={`changes-face changes-face-unknown${small ? " changes-face-sm" : ""}`}
        title="Not known"
      >
        ?
      </span>
    );
  }
  return (
    <span className={`changes-face${small ? " changes-face-sm" : ""}`} title={name}>
      <Identicon seed={seed || name} />
    </span>
  );
}

export function MakerFaces({
  makers,
  agents,
  max = 6,
  small = false,
}: {
  makers: readonly string[];
  agents?: readonly ChangeAgent[];
  max?: number;
  small?: boolean;
}) {
  const list = makers.length ? makers.slice(0, max) : ["?"];
  const seedByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents ?? []) {
      if (agent.name && agent.avatarSeed && !map.has(agent.name)) {
        map.set(agent.name, agent.avatarSeed);
      }
    }
    return map;
  }, [agents]);
  return (
    <span className="changes-faces">
      {list.map((name, idx) => (
        <MakerFace key={`${name}-${idx}`} name={name} seed={seedByName.get(name)} small={small} />
      ))}
    </span>
  );
}

export function makerNames(makers: readonly string[]): string {
  const known = makers.filter((n) => n && n !== "?");
  if (known.length === 0) return "Maker not known";
  if (known.length === 1) return known[0];
  return `${known.slice(0, -1).join(", ")} and ${known.at(-1)}`;
}

export function ticketTone(status: string): "done" | "review" | "active" | "idle" {
  const lower = status.toLowerCase();
  if (lower === "done") return "done";
  if (lower === "in_review" || lower === "review" || lower === "blocked") return "review";
  if (lower === "in_progress" || lower === "active") return "active";
  return "idle";
}

export function ProofSummary({
  proofs,
  builds = [],
}: {
  proofs: readonly ChangeProof[];
  builds?: readonly ChangeBuild[];
}) {
  const runs = proofs.filter((item) => item.kind === "run" && typeof item.passed === "number" && typeof item.total === "number");
  if (runs.length) {
    const passed = runs.reduce((sum, item) => sum + (item.passed ?? 0), 0);
    const total = runs.reduce((sum, item) => sum + (item.total ?? 0), 0);
    return (
      <span className="changes-proof changes-proof-text">
        {passed} of {total} runs pass
      </span>
    );
  }
  const testFlips = proofs.filter((item) => item.kind === "test_flip");
  if (testFlips.length) {
    return (
      <span className="changes-proof">
        <i aria-hidden="true">
          {testFlips.slice(0, 8).map((item) => (
            <u key={item.id} className={item.now === "passed" ? "is-pass" : "is-fail"} />
          ))}
        </i>
        <span>
          {testFlips.length} {testFlips.length === 1 ? "test passes" : "tests pass"}
        </span>
      </span>
    );
  }
  const metric = proofs.find((item) => item.kind === "metric" && item.now);
  if (metric) {
    return <span className="changes-proof changes-proof-text">{metric.now}</span>;
  }
  if (builds.length) {
    const failed = builds.filter((b) => b.state === "failed").length;
    const running = builds.filter((b) => b.state === "running").length;
    const passed = builds.filter((b) => b.state === "passed").length;
    const ordered = [...builds].sort((a, b) => a.startedAt - b.startedAt).slice(-8);
    const label =
      failed > 0
        ? failed === 1
          ? "1 build failed"
          : `${failed} builds failed`
        : running > 0
          ? "Running tests…"
          : builds.length === 1 && passed === 1
            ? "1 build passed"
            : `${passed} of ${builds.length} builds pass`;
    return (
      <span className={`changes-proof${failed > 0 ? " is-fail" : ""}`}>
        <i aria-hidden="true">
          {ordered.map((b) => (
            <u key={b.id} className={b.state === "passed" ? "is-pass" : "is-fail"} />
          ))}
        </i>
        <span>{label}</span>
      </span>
    );
  }
  return <span className="changes-proof" />;
}

export function formatTicketStatus(status: string): string {
  const lower = (status || "").trim().toLowerCase();
  if (lower === "in_progress" || lower === "active") return "In progress";
  if (lower === "in_review" || lower === "review") return "In review";
  if (lower === "todo") return "To do";
  if (lower === "done") return "Done";
  if (lower === "backlog") return "Backlog";
  if (lower === "blocked") return "Blocked";
  if (lower === "cancelled") return "Cancelled";
  if (!lower) return "";
  const words = lower.replace(/_/g, " ");
  return words[0]!.toUpperCase() + words.slice(1);
}

export function formatChangeTime(ms: number | null | undefined): string {
  if (!ms) return "";
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  return `${date.getDate()} ${date.toLocaleDateString("en-GB", { month: "short" })}`;
}

export function formatChangeWhen(ms: number | null | undefined): string {
  if (!ms) return "";
  const date = new Date(ms);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `at ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  }
  return `on ${date.getDate()} ${date.toLocaleDateString("en-GB", { month: "short" })}`;
}

/** The line everything comes from: fine lines that open between two changes and meet at each. */
function trunkOf(x: number, knots: readonly number[]): string {
  let d = "";
  for (let line = 0; line < 7; line++) {
    const off = x + (line / 6 - 0.5) * 9;
    d += `M${x} ${knots[0]}`;
    for (let n = 1; n < knots.length; n++) {
      const from = knots[n - 1]!, to = knots[n]!, reach = (to - from) * 0.32;
      d += `C${off} ${from + reach} ${off} ${to - reach} ${x} ${to}`;
    }
  }
  return d;
}

type FlowPlacement = {
  item: ChangeSummary;
  a: number;
  b: number;
  lane: number;
};

export function HistoryFlowSvg({
  items,
  rowHeight,
  railWidth,
  hoveredKey,
  matchFilter,
}: {
  items: readonly ChangeSummary[];
  rowHeight: number;
  railWidth: number;
  hoveredKey: string | null;
  matchFilter: ((item: ChangeSummary) => boolean) | null;
}) {
  const { totalHeight, mainX, tops, placements, gap } = useMemo(() => {
    const rowTops = items.map((_, idx) => idx * rowHeight + rowHeight / 2);
    const total = items.length * rowHeight;
    const xPos = railWidth - 8;
    const nowMs = Date.now();
    const endOf = (item: ChangeSummary) => item.endedAt ?? item.startedAt ?? nowMs;
    const yForTime = (timestamp: number) => {
      if (!items.length) return 0;
      if (timestamp >= endOf(items[0])) return rowTops[0];
      for (let i = 1; i < items.length; i++) {
        const a = endOf(items[i - 1]);
        const b = endOf(items[i]);
        if (timestamp >= b) {
          return rowTops[i] - (rowTops[i] - rowTops[i - 1]) * (a === b ? 0 : (timestamp - b) / (a - b));
        }
      }
      return total + 14;
    };

    const sorted: FlowPlacement[] = items
      .map((item, idx) => ({
        item,
        a: rowTops[idx],
        b: Math.max(yForTime(item.startedAt || endOf(item)), rowTops[idx] + 26),
        lane: 0,
      }))
      .sort((p, q) => p.b - p.a - (q.b - q.a));

    const lanes: FlowPlacement[][] = [];
    for (const entry of sorted) {
      let laneIdx = 0;
      while ((lanes[laneIdx] ?? []).some((other) => other.a < entry.b && other.b > entry.a)) {
        laneIdx += 1;
      }
      if (!lanes[laneIdx]) lanes[laneIdx] = [];
      lanes[laneIdx].push(entry);
      entry.lane = laneIdx;
    }

    const maxLane = sorted.reduce((m, entry) => Math.max(m, entry.lane), 0);
    const laneStep = railWidth < 60 ? 7 : 11;
    const laneGap = Math.min(laneStep, Math.max(4, (xPos - 6) / (maxLane + 1)));
    return {
      totalHeight: total,
      mainX: xPos,
      tops: rowTops,
      placements: sorted,
      gap: laneGap,
    };
  }, [items, rowHeight, railWidth]);

  if (!items.length) return null;
  const firstStart = items[0].endedAt ? 0 : tops[0];

  return (
    <svg width={railWidth} height={totalHeight} className="changes-flow-svg" aria-hidden="true">
      <path className="changes-flow-main" d={trunkOf(mainX, [firstStart, ...tops.filter((top) => top > firstStart), totalHeight])} />
      {placements.map(({ item, a, b, lane }) => {
        const lines = item.tag === "critical" ? 9 : 5;
        const reach = Math.min(16, (b - a) / 2);
        const broad = Math.min(gap * 0.95, 2.1 * (lines - 1));
        const isMatched = matchFilter ? matchFilter(item) : null;
        const isHovered = !matchFilter && hoveredKey !== null;
        const lit = isMatched === true || (isHovered && hoveredKey === item.changeKey);
        const dim = isMatched === false || (isHovered && hoveredKey !== item.changeKey);
        let d = "";
        for (let line = 0; line < lines; line++) {
          const inward = line / (lines - 1);
          const x = mainX - (lane + 1) * gap - inward * broad + (lines > 5 ? 3 : 0);
          const r = reach * (1 - 0.25 * inward);
          d += `M${mainX} ${a}C${x} ${a} ${x} ${a + 2} ${x} ${a + r}`;
          d += b > totalHeight ? `V${totalHeight}` : `V${b - r}C${x} ${b - 2} ${x} ${b} ${mainX} ${b}`;
        }
        const weightClass = item.tag === "critical" ? " is-critical" : "";
        return (
          <path
            key={item.changeKey}
            d={d}
            className={`changes-flow-branch${weightClass}${lit ? " is-lit" : ""}${dim ? " is-off" : ""}`}
          />
        );
      })}
      {items.map((item, idx) => {
        const isCritical = item.tag === "critical";
        const isStopped = Boolean(item.gate?.stopped);
        const radius = isCritical ? 4.6 : 3.4;
        return (
          <circle
            key={item.changeKey}
            cx={mainX}
            cy={tops[idx]}
            r={radius}
            className={`changes-flow-dot${isCritical ? " is-critical" : ""}${isStopped ? " is-stop" : ""}`}
          />
        );
      })}
    </svg>
  );
}
