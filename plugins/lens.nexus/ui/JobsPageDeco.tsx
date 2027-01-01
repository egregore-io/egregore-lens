/**
 * Obsidian Deco Jobs page: All list, Conditional gate flow, Scheduled 24-hour
 * concentric clock, Subscribed wires, and inline detail / sentence editor.
 *
 * Strictly thin view over `useJobsPage` (`state` + `commands`): zero polling,
 * zero timers, zero direct backend calls, and every visual attribute driven
 * by registered `--lens-jobs-*` tokens and the shared `LineFigure` motion loop.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import {
  Archive,
  BookOpen,
  ChevronDown,
  CircleHelp,
  FileSearch,
  FolderKanban,
  GitMerge,
  Globe,
  List,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanLine,
  Search,
  ShieldOff,
  Trash2,
} from "lucide-react";
import { useQuietLayout } from "@/lib/lensTheme";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  Identicon,
  LineFigure,
  Popover,
  PopoverContent,
  PopoverTrigger,
  type LineSheet,
} from "@/ui/design/primitives";
import {
  PROJECT_FILTER_ALL,
  PROJECT_FILTER_NONE,
  WIRE_END_LOG,
  WIRE_END_UNKNOWN,
  clockTime,
  ticksThatSent,
  wireTargetKey,
  type JobGlyph,
  type JobItemModel,
  type JobsCategory,
  type ScheduledClockModel,
  type SubscribedWiresModel,
} from "./jobsPageModel";
import {
  useJobsPage,
  type JobsPendingAction,
} from "./useJobsPage";
import { useNexusSnapshot } from "./hooks";
import { isHumanMember, isRemoteMember, type NexusMember } from "./model";
import {
  humanEntryMessage,
  humanTarget,
  loopTargetGateway,
  type LoopDraft,
  type LoopEntry,
  type LoopKind,
  type LoopRow,
  type LoopsBackend,
} from "./loopsApi";
import type { NexusUi } from "./runtime";
import { LoopsPage, type LoopsPageProps } from "./LoopsPage";
import { PhoneJobs } from "./PhoneJobs";
import { openProfile } from "./components/NexusDirectory";
import type { IdentityMutationExpected, SystemIdentity } from "./systemIdentities";
import { useListInRail, useSideInRail, WindowList, WindowSide } from "@/ui/workbench/wholeScreen";
import { RailLine, RailLines } from "@/plugin/railLines";
import "./jobsPageDeco.css";

export type JobsPageDecoProps = Readonly<{
  backend: LoopsBackend;
  ui?: NexusUi;
  projectId?: string;
  targets?: readonly string[];
  targetLabels?: ReadonlyMap<string, string>;
  projectLabels?: ReadonlyMap<string, string>;
  gatewayUrl?: string;
  owners?: readonly { agentId: string; name: string }[];
  initialQuery?: string;
  onOpenAgent?: (target: string) => void;
  onOpenProject?: (projectId: string) => void;
  nowMs?: number;
}>;

type SentenceDraft = {
  loopId?: string;
  name: string;
  whenPreset: string;
  customSchedule: string;
  what: "script" | "reminder";
  target: string;
  delivery: "wake" | "quiet";
  project: string;
  command: string;
};

const SCHEDULE_PRESETS: readonly { id: string; label: string; kind: LoopKind; schedule: string | null }[] = [
  { id: "subscribed", label: "Subscribed", kind: "watcher", schedule: null },
  { id: "Every 15 minutes", label: "Every 15 minutes", kind: "script", schedule: "Every 15 minutes" },
  { id: "Every 30 minutes", label: "Every 30 minutes", kind: "script", schedule: "Every 30 minutes" },
  { id: "hourly", label: "Every hour", kind: "script", schedule: "hourly" },
  { id: "Every hour at :30", label: "Every hour at :30", kind: "script", schedule: "Every hour at :30" },
  { id: "Every 6 hours", label: "Every 6 hours", kind: "script", schedule: "Every 6 hours" },
  { id: "Daily at 9:00", label: "Every day at 9:00", kind: "script", schedule: "Daily at 9:00" },
  { id: "daily", label: "Every day at midnight", kind: "script", schedule: "daily" },
  { id: "weekly", label: "Every Monday", kind: "script", schedule: "weekly" },
  { id: "custom", label: "Custom schedule", kind: "script", schedule: "" },
];

const CANONICAL_SCHEDULE_PRESET: Record<string, string> = {
  "Every hour": "hourly",
  "Every day": "daily",
  "Every week": "weekly",
};

const NOBODY_TOKEN = "__nobody__";
const NO_PROJECT_TOKEN = "__none__";

function tokenColor(canvas: HTMLCanvasElement, varName: string, fallback: string): string {
  const value = getComputedStyle(canvas).getPropertyValue(varName).trim();
  return value || fallback;
}

function formatWhenWithProject(job: JobItemModel, projectFilter: string): string {
  const base = job.isOn ? job.whenLabel : "Paused";
  if (job.projectLabel && projectFilter === PROJECT_FILTER_ALL) {
    return `${base}, ${job.projectLabel}`;
  }
  return base;
}

const JOB_ICONS = {
  mail: BookOpen,
  web: Globe,
  code: GitMerge,
  reminder: FileSearch,
  script: ScanLine,
} satisfies Record<JobGlyph, typeof BookOpen>;

function jobIcon(job: JobItemModel) {
  const Icon = JOB_ICONS[job.glyph];
  return <Icon aria-hidden="true" />;
}

/** Whom a job without a named recipient tells. */
function untoldLabel(job: JobItemModel): string {
  return job.recipientUnknown ? "not known" : "only the log";
}

function defaultDraftForCategory(
  category: JobsCategory,
  projectFilter: string,
  defaultTarget: string,
): SentenceDraft {
  const project =
    projectFilter !== PROJECT_FILTER_ALL && projectFilter !== PROJECT_FILTER_NONE
      ? projectFilter
      : NO_PROJECT_TOKEN;
  if (category === "subscribed" || category === "scripts") {
    const tells = category === "subscribed";
    return {
      name: "",
      whenPreset: "subscribed",
      customSchedule: "",
      what: "script",
      target: tells ? defaultTarget : NOBODY_TOKEN,
      delivery: tells ? "wake" : "quiet",
      project,
      command: "",
    };
  }
  if (category === "scheduled") {
    return {
      name: "",
      whenPreset: "Daily at 9:00",
      customSchedule: "",
      what: "reminder",
      target: defaultTarget,
      delivery: "wake",
      project,
      command: "",
    };
  }
  return {
    name: "",
    whenPreset: "Every 15 minutes",
    customSchedule: "",
    what: "script",
    target: defaultTarget,
    delivery: "wake",
    project,
    command: "",
  };
}

function draftFromJob(job: JobItemModel): SentenceDraft {
  const raw = job.raw as Partial<LoopRow>;
  const rawSchedule = raw.schedule ?? null;
  let whenPreset = "hourly";
  let customSchedule = "";
  if (job.kind === "watcher" || rawSchedule === null) {
    whenPreset = "subscribed";
  } else {
    const normalized = CANONICAL_SCHEDULE_PRESET[rawSchedule] ?? rawSchedule;
    if (SCHEDULE_PRESETS.some((preset) => preset.id === normalized)) {
      whenPreset = normalized;
    } else {
      whenPreset = "custom";
      customSchedule = rawSchedule;
    }
  }
  return {
    loopId: job.id,
    name: job.rawName,
    whenPreset,
    customSchedule,
    what: job.kind === "reminder" ? "reminder" : "script",
    target: job.targetToken ?? NOBODY_TOKEN,
    delivery: job.delivery ?? "quiet",
    project: job.projectId ?? NO_PROJECT_TOKEN,
    command: job.command ?? "",
  };
}

function CategoryGlyph({ category }: { category: Exclude<JobsCategory, "all"> }) {
  if (category === "conditional") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 4 20 12 12 20 4 12Z" />
      </svg>
    );
  }
  if (category === "scheduled") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" />
        <path d="M12 7v5l3 2" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="19" cy="5" r="2" />
      <circle cx="19" cy="19" r="2" />
      <path d="M7 12c6 0 4-7 10-7M7 12c6 0 4 7 10 7" />
    </svg>
  );
}

function DiamondMark() {
  return (
    <svg className="nx-jb-gt" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 1 11 6 6 11 1 6Z" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function ConditionalLanesView({
  jobs,
  overflowCount,
  selectedJobId,
  projectFilter,
  onSelectJob,
  onShowAll,
}: {
  jobs: readonly JobItemModel[];
  overflowCount: number;
  selectedJobId: string | null;
  projectFilter: string;
  onSelectJob: (id: string) => void;
  onShowAll: () => void;
}) {
  const containerRef = useRef<HTMLElement>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const drawLanes = useCallback(
    ({ ctx, time, ink, canvas }: LineSheet) => {
      const box = containerRef.current;
      if (!box) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const warnColor = tokenColor(canvas, "--lens-jobs-warn", ink);
      const rows = box.querySelectorAll<HTMLButtonElement>("[data-cond-job]");

      rows.forEach((button, index) => {
        const id = button.dataset.condJob;
        const job = jobs.find((item) => item.id === id);
        if (!job) return;
        const ln1 = button.querySelector<HTMLElement>(".nx-jb-ln1");
        const ln2 = button.querySelector<HTMLElement>(".nx-jb-ln2");
        const gate = button.querySelector<HTMLElement>(".nx-jb-gd");
        if (!ln1 || !ln2 || !gate) return;

        const a = ln1.getBoundingClientRect();
        const z = ln2.getBoundingClientRect();
        const d = gate.getBoundingClientRect();
        const y = a.top + a.height / 2 - rect.top;
        const x0 = a.left - rect.left;
        const x1 = d.left - rect.left - 2;
        const x2 = z.left - rect.left;
        const x3 = z.right - rect.left;
        const active = job.id === selectedJobId || job.id === hoveredId;
        const weight = job.isOn ? (active ? 1 : 0.62) : 0.25;
        const pushed = job.pushedCount ?? 0;

        const strokeLine = (p: number, q: number, alpha: number, dashed: boolean) => {
          if (q - p < 4) return;
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.strokeStyle = ink;
          ctx.lineWidth = 1;
          ctx.setLineDash(dashed ? [2, 6] : []);
          ctx.beginPath();
          ctx.moveTo(p, y);
          ctx.lineTo(q, y);
          ctx.stroke();
          ctx.restore();
        };

        strokeLine(x0, x1, 0.2 * weight, false);
        strokeLine(x2, x3, (pushed > 0 ? 0.52 : 0.18) * weight, pushed === 0);

        if (!job.isOn) return;

        // What it looked at: known looks, its schedule, or at least what came through.
        const looks = job.looksCount ?? (job.category === "scheduled" ? job.runsPerDay : pushed);
        const dotCount = looks > 0 ? Math.min(6, 2 + Math.round(Math.log10(looks + 1) * 1.3)) : 0;
        const speed = 0.16 + dotCount * 0.035;
        for (let q = 0; q < dotCount; q += 1) {
          const u = (time * speed + q / dotCount + index * 0.137) % 1.25;
          const fall = Math.max(0, u - 1) / 0.25;
          const px = u < 1 ? x0 + (x1 - x0) * u : x1 - 2 - fall * 3;
          const py = y + fall * fall * 15;
          ctx.save();
          ctx.globalAlpha = (u < 1 ? Math.min(1, u * 5) * 0.75 : 0.6 * (1 - fall)) * weight;
          ctx.fillStyle = ink;
          ctx.beginPath();
          ctx.arc(px, py, 1.9, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }

        if (pushed > 0 && x3 - x2 > 4) {
          const passCount = Math.min(3, Math.ceil(Math.log2(pushed + 1)));
          for (let q = 0; q < passCount; q += 1) {
            const u = (time * 0.16 + q / passCount + index * 0.31) % 1;
            ctx.save();
            ctx.globalAlpha = weight;
            ctx.fillStyle = job.needsLook ? warnColor : ink;
            ctx.beginPath();
            ctx.arc(x2 + (x3 - x2) * u, y, active ? 3.2 : 2.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      });
    },
    [jobs, selectedJobId, hoveredId],
  );

  if (jobs.length === 0) {
    return (
      <section className="nx-jb-cnd" data-testid="jobs-conditional-empty">
        <div className="nx-jb-empty">
          <p>No job with a condition here.</p>
          <p className="nx-jb-sm">
            Jobs appear in Conditional once they report an explicit condition.
          </p>
        </div>
      </section>
    );
  }

  return (
    <section
      ref={containerRef}
      className="nx-jb-cnd"
      data-testid="jobs-conditional-view"
    >
      <LineFigure draw={drawLanes} className="nx-jb-cv" follows />
      <div className="nx-jb-cdh" aria-hidden="true">
        <span>What it looks at</span>
        <span />
        <span>Only if</span>
        <span />
        <span>Then it tells</span>
      </div>
      {jobs.map((job) => {
        const seenText =
          job.category === "subscribed"
            ? job.pushedCount !== null
              ? job.pushedCount > 0
                ? `${job.pushedCount.toLocaleString()} came through`
                : "Nothing came through"
              : job.lastRunAt
                ? `Last ran ${job.lastRunLabel}`
                : "Watching"
            : job.looksCount !== null && job.pushedCount !== null
              ? `met ${job.pushedCount.toLocaleString()} of ${job.looksCount.toLocaleString()}`
              : job.lastRunAt
                ? `Last ran ${job.lastRunLabel}`
                : job.cadenceLabel;
        return (
          <button
            key={job.id}
            type="button"
            className={`nx-jb-cdr${job.isOn ? "" : " is-off"}`}
            data-cond-job={job.id}
            aria-current={job.id === selectedJobId ? "true" : undefined}
            onClick={() => onSelectJob(job.id)}
            onPointerEnter={() => setHoveredId(job.id)}
            onPointerLeave={() => setHoveredId((cur) => (cur === job.id ? null : cur))}
          >
            <span className="nx-jb-c0">
              <span className="nx-jb-nm nx-jb-cut">{job.name}</span>
              <span className="nx-jb-sm nx-jb-cut">
                {formatWhenWithProject(job, projectFilter)}
              </span>
            </span>
            <span className="nx-jb-ln1" aria-hidden="true" />
            <span className="nx-jb-cq">
              <i className={`nx-jb-gd${job.needsLook ? " is-warn" : ""}`} aria-hidden="true" />
              <span>
                <span className="nx-jb-cq-tx">{job.condition}</span>
                <span className="nx-jb-fa">{seenText}</span>
              </span>
            </span>
            <span className="nx-jb-ln2" aria-hidden="true" />
            <span className="nx-jb-jt">
              {job.targetKind !== "none" ? (
                <>
                  <Identicon seed={job.targetSeed} className="nx-jb-face-md" />
                  <span className="nx-jb-cut">{job.targetLabel}</span>
                </>
              ) : (
                <>
                  <span className="nx-jb-ji nx-jb-ji-sm">
                    <Archive aria-hidden="true" />
                  </span>
                  <span className="nx-jb-cut">{untoldLabel(job)}</span>
                </>
              )}
            </span>
          </button>
        );
      })}
      {overflowCount > 0 && (
        <button type="button" className="nx-jb-more" onClick={onShowAll}>
          {overflowCount} more in All
        </button>
      )}
    </section>
  );
}

function ScheduledClockView({
  clock,
  selectedJobId,
  projectFilter,
  nowMs,
  onSelectJob,
  onJumpToList,
}: {
  clock: ScheduledClockModel;
  selectedJobId: string | null;
  projectFilter: string;
  /** Only given where the time has to stand still; else the hand shows the time it is. */
  nowMs?: number;
  onSelectJob: (id: string) => void;
  onJumpToList: () => void;
}) {
  const dialRef = useRef<HTMLDivElement>(null);
  const [hoveredRing, setHoveredRing] = useState<string | "__overflow__" | null>(null);

  const hasOverflow = clock.overflowCount > 0 ? 1 : 0;
  const ringStep = clock.rings.length + hasOverflow > 8 ? 0.0335 : 0.036;
  const ringRadius = useCallback(
    (index: number) => 0.462 - (index + hasOverflow) * ringStep,
    [hasOverflow, ringStep],
  );


  // Worked out once per change of the jobs; the dial draws many times a second.
  const sent = useMemo(
    () => new Map(clock.rings.map((ring) => [ring.job.id, ticksThatSent(ring.ticks24h, ring.job.pushedAt)])),
    [clock.rings],
  );

  const activeRingJob = useMemo(() => {
    if (hoveredRing && hoveredRing !== "__overflow__") {
      return clock.rings.find((entry) => entry.job.id === hoveredRing)?.job ?? null;
    }
    if (hoveredRing === "__overflow__") return null;
    if (selectedJobId) {
      return clock.rings.find((entry) => entry.job.id === selectedJobId)?.job ?? null;
    }
    return null;
  }, [clock.rings, hoveredRing, selectedJobId]);

  const hitTestDial = useCallback(
    (event: MouseEvent<HTMLDivElement> | PointerEvent<HTMLDivElement>): string | "__overflow__" | null => {
      const dial = dialRef.current;
      if (!dial) return null;
      const rect = dial.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const dist =
        Math.hypot(
          event.clientX - rect.left - rect.width / 2,
          event.clientY - rect.top - rect.height / 2,
        ) /
        rect.width /
        0.92;
      if (hasOverflow && Math.abs(dist - 0.462) < 0.017) {
        return "__overflow__";
      }
      const index = clock.rings.findIndex((_, idx) => Math.abs(ringRadius(idx) - dist) < 0.017);
      return index >= 0 ? clock.rings[index]!.job.id : null;
    },
    [clock.rings, hasOverflow, ringRadius],
  );

  const drawClock = useCallback(
    ({ ctx, width, height, time, ink, canvas }: LineSheet) => {
      const size = Math.min(width, height);
      if (size <= 0) return;
      const cx = width / 2;
      const cy = height / 2;
      const top = -Math.PI / 2;
      const now = new Date(nowMs ?? Date.now());
      const nowHour = now.getHours() + now.getMinutes() / 60 + now.getSeconds() / 3600;
      const nowHandColor = tokenColor(canvas, "--lens-jobs-now-hand", ink);
      const warnColor = tokenColor(canvas, "--lens-jobs-warn", ink);
      const litId =
        hoveredRing && hoveredRing !== "__overflow__"
          ? hoveredRing
          : clock.rings.some((entry) => entry.job.id === selectedJobId)
            ? selectedJobId
            : null;

      const drawRay = (angle: number, r0: number, r1: number, color: string, alpha: number, lw: number) => {
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * r0 * size, cy + Math.sin(angle) * r0 * size);
        ctx.lineTo(cx + Math.cos(angle) * r1 * size, cy + Math.sin(angle) * r1 * size);
        ctx.stroke();
        ctx.restore();
      };

      if (hasOverflow) {
        const density = clock.outerBandDensity;
        const maxDen = Math.max(1, ...density);
        const minDen = Math.min(...density);
        density.forEach((value, idx) => {
          const factor = maxDen > minDen ? (value - minDen) / (maxDen - minDen) : 0.4;
          const angle = top + ((idx + 0.5) / 48) * Math.PI * 2;
          const past = idx / 2 <= nowHour;
          ctx.save();
          ctx.globalAlpha = (past ? 0.42 : 0.18) * (hoveredRing === "__overflow__" ? 1.5 : 1);
          ctx.fillStyle = ink;
          ctx.beginPath();
          ctx.arc(
            cx + Math.cos(angle) * 0.462 * size,
            cy + Math.sin(angle) * 0.462 * size,
            size * (0.0035 + 0.0065 * factor),
            0,
            Math.PI * 2,
          );
          ctx.fill();
          ctx.restore();
        });
      }

      clock.rings.forEach((ring, idx) => {
        const r = ringRadius(idx);
        const isLit = ring.job.id === litId;
        const dim = litId && !isLit ? 0.48 : 1;

        ctx.save();
        ctx.globalAlpha = isLit ? 0.24 : 0.08;
        ctx.strokeStyle = ink;
        ctx.lineWidth = isLit ? 1.2 : 0.8;
        ctx.beginPath();
        ctx.arc(cx, cy, r * size, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        if (!ring.job.isOn) return;

        const ticks = ring.ticks24h;
        const few = ticks.length <= 48;
        const highlightAll = ring.job.kind === "reminder";
        const highlighted = sent.get(ring.job.id);

        ticks.forEach((hour, tickIdx) => {
          const past = hour <= nowHour;
          const bright = highlightAll || highlighted?.has(tickIdx) === true;
          const len = bright ? 0.0125 : few ? 0.0085 : 0.005;
          const alpha = (bright ? (past ? 0.95 : 0.42) : past ? 0.42 : 0.17) * dim * (isLit ? 1.25 : 1);
          const stroke = ring.job.needsLook && bright ? warnColor : ink;
          drawRay(
            top + (hour / 24) * Math.PI * 2,
            r - len,
            r + len,
            stroke,
            alpha,
            bright ? 2.3 : few ? 1.6 : 0.9,
          );
        });
      });

      // Live current-time hand with gentle tip pulse
      const handAngle = top + (nowHour / 24) * Math.PI * 2;
      drawRay(handAngle, 0.17, 0.482, nowHandColor, 0.9, 1.6);
      const pulse = (time % 2) / 2;
      ctx.save();
      ctx.globalAlpha = 0.5 * (1 - pulse);
      ctx.strokeStyle = nowHandColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(
        cx + Math.cos(handAngle) * size * 0.482,
        cy + Math.sin(handAngle) * size * 0.482,
        3 + pulse * 6,
        0,
        Math.PI * 2,
      );
      ctx.stroke();
      ctx.restore();
    },
    [clock.outerBandDensity, clock.rings, sent, hasOverflow, hoveredRing, nowMs, ringRadius, selectedJobId],
  );

  const conditions = clock.rings.some((ring) => ring.job.condition);
  if (clock.rings.length === 0) {
    return (
      <div className="nx-jb-empty" data-testid="jobs-scheduled-empty">
        <p>Nothing is scheduled here.</p>
      </div>
    );
  }

  return (
    <section className="nx-jb-rng" data-testid="jobs-scheduled-view">
      <div className="nx-jb-dw">
        <div
          ref={dialRef}
          className="nx-jb-dial"
          style={{ cursor: hoveredRing ? "pointer" : undefined }}
          onPointerMove={(event) => setHoveredRing(hitTestDial(event))}
          onPointerLeave={() => setHoveredRing(null)}
          onClick={(event) => {
            const hit = hitTestDial(event);
            if (hit === "__overflow__") onJumpToList();
            else if (hit) onSelectJob(hit);
          }}
        >
          <LineFigure
            draw={drawClock}
            label="24-hour schedule clock showing concentric job rings and current time"
          />
          <div className="nx-jb-mid" aria-live="off">
            {hoveredRing === "__overflow__" ? (
              <>
                <b className="is-name">{clock.overflowCount} more jobs</b>
                <span>press to see them</span>
              </>
            ) : activeRingJob ? (
              <>
                <b className="is-name">{activeRingJob.name}</b>
                <span>
                  {activeRingJob.isOn
                    ? activeRingJob.nextRunAt
                      ? `${activeRingJob.kind === "reminder" ? "reminds" : "looks again"} at ${clockTime(activeRingJob.nextRunAt, nowMs ?? Date.now())}`
                      : activeRingJob.whenLabel
                    : "paused"}
                </span>
              </>
            ) : clock.nextJob && clock.nextTimeLabel ? (
              <>
                <b>{clock.nextTimeLabel}</b>
                <span>is the next look</span>
              </>
            ) : (
              <>
                <b>{clock.rings.filter((r) => r.job.isOn).length}</b>
                <span>scheduled</span>
              </>
            )}
          </div>
          {[0, 6, 12, 18].map((hour) => {
            const angle = (hour / 24) * Math.PI * 2 - Math.PI / 2;
            return (
              <span
                key={hour}
                className="nx-jb-hr"
                style={{
                  left: `${50 + Math.cos(angle) * 47.6}%`,
                  top: `${50 + Math.sin(angle) * 47.6}%`,
                }}
              >
                {hour}
              </span>
            );
          })}
        </div>
      </div>

      <div className="nx-jb-rl">
        {clock.legendRepeating.length > 0 && (
          <>
            <h3>Again and again</h3>
            {clock.legendRepeating.map((job) => (
              <button
                key={job.id}
                type="button"
                className={`nx-jb-rj${job.isOn ? "" : " is-off"}`}
                aria-current={job.id === selectedJobId ? "true" : undefined}
                onClick={() => onSelectJob(job.id)}
                onPointerEnter={() => setHoveredRing(job.id)}
                onPointerLeave={() => setHoveredRing((cur) => (cur === job.id ? null : cur))}
              >
                <span style={{ minWidth: 0 }}>
                  <span className="nx-jb-nm nx-jb-cut">{job.name}</span>
                  <span className="nx-jb-sm nx-jb-cut">
                    {formatWhenWithProject(job, projectFilter)}
                  </span>
                </span>
                <span>
                  {job.targetKind !== "none" && (
                    <Identicon seed={job.targetSeed} className="nx-jb-face-xs" />
                  )}
                </span>
              </button>
            ))}
          </>
        )}
        {clock.legendSetTime.length > 0 && (
          <>
            <h3>At a set time</h3>
            {clock.legendSetTime.map((job) => (
              <button
                key={job.id}
                type="button"
                className={`nx-jb-rj${job.isOn ? "" : " is-off"}`}
                aria-current={job.id === selectedJobId ? "true" : undefined}
                onClick={() => onSelectJob(job.id)}
                onPointerEnter={() => setHoveredRing(job.id)}
                onPointerLeave={() => setHoveredRing((cur) => (cur === job.id ? null : cur))}
              >
                <span style={{ minWidth: 0 }}>
                  <span className="nx-jb-nm nx-jb-cut">{job.name}</span>
                  <span className="nx-jb-sm nx-jb-cut">
                    {formatWhenWithProject(job, projectFilter)}
                  </span>
                </span>
                <span>
                  {job.targetKind !== "none" && (
                    <Identicon seed={job.targetSeed} className="nx-jb-face-xs" />
                  )}
                </span>
              </button>
            ))}
          </>
        )}
        {clock.overflowCount > 0 && (
          <button type="button" className="nx-jb-more-link" onClick={onJumpToList}>
            {clock.overflowCount} more
          </button>
        )}
      </div>

      <p className="nx-jb-lg" aria-hidden="true">
        <span>
          <i />
          {conditions ? "Looked, condition not met" : "Runs"}
        </span>
        <span>
          <i className="is-pushed" />
          {conditions ? "Condition met, pushed" : "Sends a message"}
        </span>
      </p>
    </section>
  );
}

function SubscribedWiresView({
  wires,
  selectedJobId,
  projectFilter,
  onSelectJob,
  onJumpToList,
  detailSlot,
}: {
  wires: SubscribedWiresModel;
  selectedJobId: string | null;
  projectFilter: string;
  onSelectJob: (id: string) => void;
  onJumpToList: () => void;
  detailSlot: React.ReactNode;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const drawWires = useCallback(
    ({ ctx, time, ink, canvas }: LineSheet) => {
      const stage = stageRef.current;
      const list = listRef.current;
      if (!stage || !list) return;
      const stageRect = stage.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      if (stageRect.width <= 0 || stageRect.height <= 0) return;
      const groundColor = tokenColor(canvas, "--lens-jobs-ground", ink);
      const warnColor = tokenColor(canvas, "--lens-jobs-warn", ink);
      const buttons = stage.querySelectorAll<HTMLButtonElement>("[data-sub-job]");

      buttons.forEach((button, index) => {
        const id = button.dataset.subJob;
        const job = wires.jobs.find((item) => item.id === id);
        if (!job) return;
        const rowRect = button.getBoundingClientRect();
        const midY = rowRect.top + rowRect.height / 2;
        if (midY < listRect.top || midY > listRect.bottom) return;

        const targetEl = stage.querySelector<HTMLElement>(
          `[data-sub-target="${CSS.escape(wireTargetKey(job))}"]`,
        );
        if (!targetEl) return;
        const targetRect = targetEl.getBoundingClientRect();
        if (targetRect.width <= 0) return;

        const x0 = rowRect.right - stageRect.left + 3;
        const y0 = midY - stageRect.top;
        const x1 = targetRect.left - stageRect.left - 3;
        const y1 = targetRect.top + targetRect.height / 2 - stageRect.top;
        if (x1 - x0 < 8) return;

        const active = job.id === selectedJobId || job.id === hoveredId;
        const pushed = job.pushedCount ?? 0;
        const strands = pushed > 0 ? Math.min(9, 2 + Math.ceil(Math.sqrt(pushed) * 1.4)) : 1;
        const mx = (x0 + x1) / 2;

        const pointAt = (u: number, offset: number): [number, number] => {
          const q = 1 - u;
          const x = q * q * q * x0 + 3 * q * q * u * mx + 3 * q * u * u * mx + u * u * u * x1;
          const y =
            q * q * q * y0 +
            3 * q * q * u * y0 +
            3 * q * u * u * y1 +
            u * u * u * y1 +
            offset * Math.sin(u * Math.PI) * (1 + 0.25 * Math.sin(time * 0.35 + index)) +
            Math.sin(u * 7 + time * 0.3 + offset) * 0.8;
          return [x, y];
        };

        for (let strand = 0; strand < strands; strand += 1) {
          const offset = (strand - (strands - 1) / 2) * 3.2;
          ctx.save();
          ctx.beginPath();
          for (let step = 0; step <= 36; step += 1) {
            const [px, py] = pointAt(step / 36, offset);
            if (step === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.strokeStyle = job.needsLook && active ? warnColor : ink;
          ctx.globalAlpha = !job.isOn ? 0.06 : active ? 0.62 : job.targetKind !== "none" ? 0.22 : 0.1;
          ctx.lineWidth = active ? 1.2 : 0.85;
          if (!job.isOn || job.targetKind === "none") ctx.setLineDash([2, 6]);
          ctx.stroke();
          ctx.restore();
        }

        if (job.condition && job.isOn) {
          const [gx, gy] = pointAt(0.2, 0);
          const radius = active ? 7.5 : 6;
          const arriving = pushed > 0 || (job.looksCount ?? 0) > 0 ? 3 : 0;
          for (let dot = 0; dot < arriving; dot += 1) {
            const u = (time * 0.3 + dot / 3 + index * 0.21) % 1;
            const [px, py] = pointAt(u * 0.2, 0);
            ctx.save();
            ctx.globalAlpha = 0.72 * (1 - u);
            ctx.fillStyle = ink;
            ctx.beginPath();
            ctx.arc(px, py, 1.7, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(gx, gy - radius);
          ctx.lineTo(gx + radius, gy);
          ctx.lineTo(gx, gy + radius);
          ctx.lineTo(gx - radius, gy);
          ctx.closePath();
          ctx.fillStyle = groundColor;
          ctx.fill();
          ctx.strokeStyle = ink;
          ctx.globalAlpha = active ? 1 : 0.6;
          ctx.lineWidth = 1.3;
          ctx.stroke();
          ctx.restore();
        }

        // One dot for a message that was sent; none while nothing is known to be sent.
        if (job.isOn && job.targetKind !== "none") {
          const dotCount = Math.min(3, pushed);
          for (let dot = 0; dot < dotCount; dot += 1) {
            const u = (time * 0.09 + dot / dotCount + index * 0.37) % 1;
            const [px, py] = pointAt(job.condition ? 0.2 + u * 0.8 : u, 0);
            ctx.save();
            ctx.globalAlpha = active ? 0.96 : 0.72;
            ctx.fillStyle = job.needsLook ? warnColor : ink;
            ctx.beginPath();
            ctx.arc(px, py, active ? 3.2 : 2.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      });
    },
    [wires.jobs, selectedJobId, hoveredId],
  );

  if (wires.jobs.length === 0) {
    return (
      <div className="nx-jb-jl" data-testid="jobs-subscribed-empty">
        <div className="nx-jb-empty">
          <p>No job is subscribed here.</p>
        </div>
        {detailSlot}
      </div>
    );
  }

  return (
    <div ref={stageRef} className="nx-jb-sub" data-testid="jobs-subscribed-view">
      <LineFigure draw={drawWires} className="nx-jb-cv" follows />
      <div ref={listRef} className="nx-jb-jobs">
        {wires.jobs.map((job) => (
          <button
            key={job.id}
            type="button"
            className={`nx-jb-wj${job.isOn ? "" : " is-off"}`}
            data-sub-job={job.id}
            aria-current={job.id === selectedJobId ? "true" : undefined}
            onClick={() => onSelectJob(job.id)}
            onPointerEnter={() => setHoveredId(job.id)}
            onPointerLeave={() => setHoveredId((cur) => (cur === job.id ? null : cur))}
          >
            <span className={`nx-jb-ji${job.needsLook ? " nx-jb-ji-warn" : ""}`}>
              {jobIcon(job)}
            </span>
            <span style={{ minWidth: 0 }}>
              <span className="nx-jb-nm nx-jb-cut">{job.name}</span>
              <span className="nx-jb-sm nx-jb-cut">
                {formatWhenWithProject(job, projectFilter)}
              </span>
            </span>
            <span className="nx-jb-cntr">
              {job.pushedCount !== null && job.pushedCount > 0 ? (
                <b>{job.pushedCount.toLocaleString()}</b>
              ) : null}
            </span>
          </button>
        ))}
        {wires.overflowCount > 0 && (
          <button type="button" className="nx-jb-more-link" onClick={onJumpToList}>
            {wires.overflowCount} more
          </button>
        )}
      </div>

      <div className="nx-jb-who">
        {wires.recipients.map((recipient) => (
          <button
            key={recipient.key}
            type="button"
            className="nx-jb-wa"
            data-sub-target={recipient.key}
            title={recipient.label}
            onClick={() => {
              const first = wires.jobs.find((item) => wireTargetKey(item) === recipient.key);
              if (first) onSelectJob(first.id);
            }}
          >
            <Identicon seed={recipient.seed} className="nx-jb-face-lg" />
            <span style={{ minWidth: 0 }}>
              <span className="nx-jb-nm nx-jb-cut">{recipient.label}</span>
              <span className="nx-jb-fa">
                {recipient.pushedCount !== null
                  ? `${recipient.pushedCount || "no"} message${recipient.pushedCount === 1 ? "" : "s"}`
                  : `${recipient.jobCount} job${recipient.jobCount === 1 ? "" : "s"}`}
              </span>
            </span>
          </button>
        ))}
        {wires.hasUnknown && (
          <div className="nx-jb-wa nx-jb-wa-static" data-sub-target={WIRE_END_UNKNOWN}>
            <span className="nx-jb-ji">
              <CircleHelp aria-hidden="true" />
            </span>
            <span className="nx-jb-fa">recipient not known</span>
          </div>
        )}
        {wires.hasLogOnly && (
          <div className="nx-jb-wa nx-jb-wa-static" data-sub-target={WIRE_END_LOG}>
            <span className="nx-jb-ji">
              <Archive aria-hidden="true" />
            </span>
            <span className="nx-jb-fa">only the log</span>
          </div>
        )}
      </div>

      {detailSlot}
    </div>
  );
}

function JobSentenceEditor({
  initialDraft,
  targetOptions,
  projectOptions,
  busy,
  onSave,
  onCancel,
}: {
  initialDraft: SentenceDraft;
  targetOptions: readonly { token: string; label: string }[];
  projectOptions: readonly { id: string; label: string }[];
  busy: boolean;
  onSave: (draft: LoopDraft, loopId?: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<SentenceDraft>(initialDraft);
  const [validationError, setValidationError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(initialDraft);
    setValidationError("");
  }, [initialDraft]);

  const isSubscribed = draft.whenPreset === "subscribed";
  const resolvedKind: LoopKind = isSubscribed
    ? "watcher"
    : draft.what === "reminder"
      ? "reminder"
      : "script";
  const isCustomSchedule = draft.whenPreset === "custom";
  const resolvedSchedule = isSubscribed
    ? null
    : isCustomSchedule
      ? draft.customSchedule.trim() || null
      : draft.whenPreset;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmedName = draft.name.trim();
    const trimmedCommand = draft.command.trim();
    if (!trimmedName) {
      setValidationError("Give this job a name.");
      nameRef.current?.focus();
      return;
    }
    if (!isSubscribed && !resolvedSchedule) {
      setValidationError("Enter a schedule for this job.");
      return;
    }
    if (!trimmedCommand) {
      setValidationError(
        resolvedKind === "reminder"
          ? "Write what this reminder should say."
          : "Enter the command or script path to run.",
      );
      return;
    }
    if (draft.delivery === "wake" && draft.target === NOBODY_TOKEN) {
      setValidationError("Choose whom to wake, or switch to nobody.");
      return;
    }
    setValidationError("");
    const payload: LoopDraft = {
      name: trimmedName,
      kind: resolvedKind,
      target: draft.target === NOBODY_TOKEN ? null : draft.target,
      delivery: draft.target === NOBODY_TOKEN ? "quiet" : draft.delivery,
      schedule: resolvedSchedule,
      command: trimmedCommand,
      project: draft.project === NO_PROJECT_TOKEN ? null : draft.project,
    };
    await onSave(payload, draft.loopId);
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} data-testid="jobs-sentence-editor">
      <h2 className="nx-jb-j">{draft.loopId ? "Edit" : "New job"}</h2>

      <label className="nx-jb-field">
        <span className="nx-jb-field-label">Name</span>
        <input
          ref={nameRef}
          type="text"
          value={draft.name}
          placeholder="Tickets in review"
          aria-label="Job name"
          onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
        />
      </label>

      <p className="nx-jb-snt">
        <label className="nx-jb-sl">
          <select
            aria-label="When"
            value={draft.whenPreset}
            onChange={(event) => {
              const next = event.target.value;
              setDraft((prev) => ({
                ...prev,
                whenPreset: next,
                what: next === "subscribed" ? "script" : prev.what,
              }));
            }}
          >
            {SCHEDULE_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        {", "}
        <label className="nx-jb-sl">
          <select
            aria-label="What"
            value={isSubscribed ? "script" : draft.what}
            disabled={isSubscribed}
            onChange={(event) =>
              setDraft((prev) => ({
                ...prev,
                what: event.target.value === "reminder" ? "reminder" : "script",
              }))
            }
          >
            <option value="script">run a script</option>
            <option value="reminder">only remind</option>
          </select>
        </label>
        <br />
        {resolvedKind === "reminder" ? "and tell " : "and push to "}
        <label className="nx-jb-sl">
          <select
            aria-label="Whom"
            value={draft.target}
            onChange={(event) => setDraft((prev) => ({ ...prev, target: event.target.value }))}
          >
            {targetOptions.map((option) => (
              <option key={option.token} value={option.token}>
                {option.label}
              </option>
            ))}
            <option value={NOBODY_TOKEN}>nobody</option>
          </select>
        </label>
        {draft.target !== NOBODY_TOKEN ? (
          <>
            {" "}
            <span className="nx-jb-sen-end">
              <label className="nx-jb-sl">
                <select
                  aria-label="How"
                  value={draft.delivery}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      delivery: event.target.value === "quiet" ? "quiet" : "wake",
                    }))
                  }
                >
                  <option value="wake">and wake it</option>
                  <option value="quiet">without waking it</option>
                </select>
              </label>
              .
            </span>
          </>
        ) : (
          "."
        )}
        <br />
        It belongs to{" "}
        <span className="nx-jb-sen-end">
          <label className="nx-jb-sl">
            <select
              aria-label="Project"
              value={draft.project}
              onChange={(event) => setDraft((prev) => ({ ...prev, project: event.target.value }))}
            >
              <option value={NO_PROJECT_TOKEN}>no project</option>
              {projectOptions.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.label}
                </option>
              ))}
            </select>
          </label>
          .
        </span>
      </p>

      {isSubscribed && (
        <p className="nx-jb-sm nx-jb-sub-hint">
          The script decides what it listens to.
        </p>
      )}

      {isCustomSchedule && (
        <label className="nx-jb-field">
          <span className="nx-jb-field-label">Schedule</span>
          <input
            type="text"
            value={draft.customSchedule}
            placeholder="Every 5 minutes or 0 9 * * *"
            aria-label="Custom schedule"
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, customSchedule: event.target.value }))
            }
          />
        </label>
      )}

      <label className="nx-jb-field">
        <span className="nx-jb-field-label">
          {resolvedKind === "reminder" ? "What it says" : "Command or script"}
        </span>
        {resolvedKind === "reminder" ? (
          <textarea
            value={draft.command}
            placeholder="Check every ticket in review"
            aria-label="What it says"
            onChange={(event) => setDraft((prev) => ({ ...prev, command: event.target.value }))}
          />
        ) : (
          <input
            type="text"
            value={draft.command}
            placeholder="python3 scripts/watch.py"
            aria-label="Command or script"
            onChange={(event) => setDraft((prev) => ({ ...prev, command: event.target.value }))}
          />
        )}
      </label>

      {validationError && (
        <p className="nx-jb-feedback is-failed" role="alert">
          {validationError}
        </p>
      )}

      <div className="nx-jb-go" style={{ marginTop: "1.25rem" }}>
        <button type="submit" className="nx-jb-btn nx-jb-btn-key" disabled={busy}>
          {busy ? "Saving…" : draft.loopId ? "Save" : "Create"}
        </button>
        <button
          type="button"
          className="nx-jb-btn nx-jb-btn-quiet"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function IdentityActionPopover({
  identity,
  pending,
  disabled,
  identityScope,
  onConfirm,
}: {
  identity: SystemIdentity;
  pending: boolean;
  disabled: boolean;
  identityScope: Readonly<{
    sourceKey: string;
    expectedGatewayUrl?: string;
    expectedSourceGeneration?: string;
  }>;
  onConfirm: (
    name: string,
    action: "revoke" | "restore",
    expected: IdentityMutationExpected,
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [captured, setCaptured] = useState<Readonly<{
    name: string;
    action: "revoke" | "restore";
    expected: IdentityMutationExpected;
  }> | null>(null);
  useEffect(() => {
    setOpen(false);
    setCaptured(null);
  }, [identityScope.sourceKey, identity.agentId, identity.state, disabled]);
  const isRevoked = identity.state === "revoked";
  const label = pending
    ? isRevoked
      ? "Restoring…"
      : "Revoking…"
    : isRevoked
      ? "Restore"
      : "Revoke";
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && !disabled) {
      setCaptured({
        name: identity.name,
        action: isRevoked ? "restore" : "revoke",
        expected: {
          sourceKey: identityScope.sourceKey,
          agentId: identity.agentId,
          expectedGatewayUrl: identityScope.expectedGatewayUrl,
          expectedSourceGeneration: identityScope.expectedSourceGeneration,
        },
      });
      setOpen(true);
      return;
    }
    setOpen(false);
    setCaptured(null);
  };
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`nx-jb-btn${isRevoked ? "" : " nx-jb-btn-danger"}`}
          disabled={disabled}
        >
          {isRevoked ? <RotateCcw aria-hidden="true" /> : <ShieldOff aria-hidden="true" />}
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent className="nx-jb-pop nx-jb-pop-compact" align="end" sideOffset={6}>
        <p className="nx-jb-pop-note">
          {isRevoked
            ? `Restore ${identity.name} so it can speak on the bus again?`
            : `Revoke ${identity.name}? Its token will stop working until restored.`}
        </p>
        <button
          type="button"
          className={`nx-jb-pop-item${isRevoked ? "" : " nx-jb-btn-danger"}`}
          onClick={() => {
            const target = captured;
            setOpen(false);
            setCaptured(null);
            if (target) {
              onConfirm(target.name, target.action, target.expected);
            }
          }}
        >
          {isRevoked ? `Restore ${identity.name}` : `Revoke ${identity.name}`}
        </button>
      </PopoverContent>
    </Popover>
  );
}

export function JobsPageDeco({
  backend,
  ui,
  projectId,
  targets = [],
  targetLabels,
  projectLabels,
  gatewayUrl,
  owners = [],
  initialQuery,
  onOpenAgent,
  onOpenProject,
  nowMs,
}: JobsPageDecoProps) {
  const paneRef = useRef<HTMLDivElement>(null);
  const inRail = useListInRail();
  const detailInRail = useSideInRail();
  const [narrow, setNarrow] = useState(false);
  const [compactHeight, setCompactHeight] = useState(false);

  useEffect(() => {
    const node = paneRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      setNarrow(node.clientWidth > 0 && node.clientWidth < 900);
      setCompactHeight(node.clientHeight > 0 && node.clientHeight < 980);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const { state, commands } = useJobsPage({
    backend,
    ui,
    projectId,
    targets,
    gatewayUrl,
    targetLabels,
    projectLabels,
    initialQuery,
    narrow,
    compactHeight,
    nowMs,
  });

  const [editingDraft, setEditingDraft] = useState<SentenceDraft | null>(null);
  // Grows with every press on a job, also on the one that is open.
  const [jobAsks, countJobAsk] = useReducer((count: number) => count + 1, 0);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectMenuQuery, setProjectMenuQuery] = useState("");
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [adoptMenuOpen, setAdoptMenuOpen] = useState(false);
  const phone = usePhoneLayout();
  const [looked, setLooked] = useState(false);

  const effectiveNowMs = nowMs ?? state.observedAt ?? Date.now();
  const { model, pendingAction } = state;

  const targetOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const raw of targets) {
      if (/^agent:(?:a_s_|agt_)[a-z0-9]+$/i.test(raw) && !targetLabels?.has(raw)) continue;
      const label = humanTarget(raw, targetLabels).label;
      if (![...seen.values()].includes(label)) {
        seen.set(raw, label);
      }
    }
    for (const item of model.allItems) {
      if (item.targetToken && !seen.has(item.targetToken)) {
        seen.set(item.targetToken, item.targetLabel);
      }
    }
    return [...seen.entries()].map(([token, label]) => ({ token, label }));
  }, [targets, targetLabels, model.allItems]);

  const editableProjectOptions = useMemo(
    () =>
      model.projectOptions.filter(
        (opt) => opt.id !== PROJECT_FILTER_ALL && opt.id !== PROJECT_FILTER_NONE,
      ),
    [model.projectOptions],
  );

  const openNewJobEditor = () => {
    commands.clearFeedback();
    setEditingDraft(
      defaultDraftForCategory(
        model.effectiveCategory,
        state.projectFilter,
        targetOptions[0]?.token ?? NOBODY_TOKEN,
      ),
    );
  };

  const openEditJobEditor = (job: JobItemModel) => {
    commands.clearFeedback();
    setEditingDraft(draftFromJob(job));
  };

  const handleSelectJob = (id: string) => {
    setEditingDraft(null);
    setDeleteConfirmOpen(false);
    setAdoptMenuOpen(false);
    commands.clearFeedback();
    commands.selectJob(id);
    countJobAsk();
  };

  const handleCategoryChange = (category: JobsCategory) => {
    setEditingDraft(null);
    commands.setCategory(category);
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && model.matchedItems[0]) {
      handleSelectJob(model.matchedItems[0].id);
    }
  };

  const handleSaveDraft = async (draft: LoopDraft, loopId?: string): Promise<boolean> => {
    const result = await commands.saveJob({ draft, loopId });
    if (result.ok) {
      setEditingDraft(null);
    }
    return result.ok;
  };

  const isPending = (kind: JobsPendingAction["kind"], targetId: string) =>
    pendingAction?.kind === kind && pendingAction.targetId === targetId;

  const filteredProjectMenu = useMemo(() => {
    const q = projectMenuQuery.trim().toLowerCase();
    if (!q) return model.projectOptions;
    return model.projectOptions.filter((option) => option.label.toLowerCase().includes(q));
  }, [model.projectOptions, projectMenuQuery]);

  const subtitleText =
    state.status === "loading" || state.status === "idle"
      ? "Loading jobs…"
      : state.status === "unavailable"
        ? "Could not read jobs"
        : model.headerSummary;

  const renderMessages = (job: JobItemModel) => {
    const messages = job.messages ?? [];
    const more = (job.pushedCount ?? messages.length) - messages.length;
    return (
      <>
        <p className="nx-jb-sec">
          {job.targetKind !== "none" ? `Pushed to ${job.targetLabel}` : "Pushed"}
        </p>
        {messages.map((message, index) => (
          <div key={`${message.at}-${index}`} className="nx-jb-push">
            <span className="nx-jb-fa">{clockTime(message.at, effectiveNowMs)}</span>
            <p>{message.text}</p>
            {message.arrived === false && <span className="nx-jb-fa">did not arrive</span>}
          </div>
        ))}
        {messages.length === 0 && more <= 0 && (
          <p className="nx-jb-sm nx-jb-sec-note">Nothing since yesterday.</p>
        )}
        {more > 0 && (
          <p className="nx-jb-sm nx-jb-sec-note">{more.toLocaleString("en-US")} more since yesterday</p>
        )}
      </>
    );
  };

  const renderRuns = (job: JobItemModel) => {
    const isScript = job.category === "scripts";
    const logOnly = !isScript && job.targetKind === "none" && !job.recipientUnknown;
    if (state.historyStatus === "ready" && state.historyEntries.length === 0) {
      return logOnly ? (
        <>
          <p className="nx-jb-sec">Pushes nothing</p>
          <p className="nx-jb-sm nx-jb-sec-note">Its work stands in the log.</p>
        </>
      ) : null;
    }
    return (
      <>
        <p className="nx-jb-sec">
          <span>{isScript ? "Log" : "Recent runs"}</span>
          <button
            type="button"
            className="nx-jb-btn nx-jb-btn-quiet"
            aria-label="Read the runs again"
            onClick={commands.refreshHistory}
          >
            <RefreshCw aria-hidden="true" />
          </button>
        </p>
        {state.historyStatus === "unavailable" ? (
          <div className="nx-jb-empty nx-jb-sec-note">
            <p className="nx-jb-sm">Could not read recent runs.</p>
            <button type="button" className="nx-jb-btn" onClick={commands.refreshHistory}>
              Try again
            </button>
          </div>
        ) : state.historyEntries.length > 0 ? (
          state.historyEntries.slice(0, 6).map((entry: LoopEntry, index) => (
            <div key={`${entry.at}-${index}`} className="nx-jb-push">
              <span className="nx-jb-fa">{clockTime(entry.at, effectiveNowMs)}</span>
              <p>{humanEntryMessage(entry.message) || "Ran"}</p>
              {(entry.result === "failed" || entry.result === "error") && (
                <span className="nx-jb-fa">Failed</span>
              )}
            </div>
          ))
        ) : (
          <div className="nx-jb-skel-stack" data-testid="jobs-history-skeleton">
            <div className="nx-jb-skel-line" />
            <div className="nx-jb-skel-line" />
          </div>
        )}
      </>
    );
  };

  /** What was said and run lately, and the quiet facts. */
  const renderBelow = ({ job, canEditText }: NonNullable<typeof model.selectedDetail>) => (
    <>
      {state.feedback.text && (
        <p
          className={`nx-jb-feedback${state.feedback.failed ? " is-failed" : ""}`}
          role={state.feedback.failed ? "alert" : "status"}
        >
          {state.feedback.text}
        </p>
      )}

      {job.category !== "scripts" && (job.messages ? renderMessages(job) : renderRuns(job))}

      <div className="nx-jb-fx">
        <div>
          <small>Project</small>
          {job.projectId && onOpenProject ? (
            <button
              type="button"
              className="nx-jb-fx-link nx-jb-cut"
              onClick={() => onOpenProject(job.projectId!)}
            >
              {job.projectLabel ?? job.projectId}
            </button>
          ) : (
            <span className="nx-jb-fx-val">{job.projectLabel ?? "None"}</span>
          )}
        </div>
        {job.script && (
          <div>
            <small>Script</small>
            <span className="nx-jb-fx-val">{job.script}</span>
          </div>
        )}
        {job.command && (
          <div>
            <small>{job.kind === "reminder" ? "Message" : "Script"}</small>
            <span className="nx-jb-fx-val nx-jb-cut" title={job.command}>
              {job.command}
            </span>
          </div>
        )}
        <div>
          <small>Runs as</small>
          <span className="nx-jb-fx-val">{job.schedulerLabel}</span>
        </div>
        <div>
          <small>May change it</small>
          <span className="nx-jb-fx-val">{canEditText}</span>
        </div>
        {job.targetToken && onOpenAgent && job.targetKind === "agent" && (
          <div>
            <small>Recipient</small>
            <button
              type="button"
              className="nx-jb-fx-link nx-jb-cut"
              onClick={() => onOpenAgent(job.targetToken!)}
            >
              {job.targetLabel}
            </button>
          </div>
        )}
        {job.identity && (
          <div>
            <small>Script identity</small>
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginTop: "0.25rem" }}>
              <span className="nx-jb-fx-val">
                {job.identity.name} ({job.identity.state})
              </span>
              <IdentityActionPopover
                identity={job.identity}
                pending={isPending("identity", job.identity.name)}
                disabled={state.busy || !state.canMutateIdentities}
                identityScope={state.identityScope}
                onConfirm={(name, action, expected) =>
                  void commands.changeIdentity(name, action, expected)
                }
              />
            </div>
          </div>
        )}
      </div>
      {job.category === "scripts" && renderRuns(job)}
    </>
  );

  const renderDetailCard = () => phone ? detailCard() : (
    <WindowSide id="job" label="Job" asked={editingDraft ?? jobAsks}>{detailCard()}</WindowSide>
  );
  const detailCard = () => {
    if (editingDraft) {
      return (
        <aside className="nx-jb-sd" aria-label="Job editor">
          <JobSentenceEditor
            initialDraft={editingDraft}
            targetOptions={targetOptions}
            projectOptions={editableProjectOptions}
            busy={state.busy && pendingAction?.kind === "save"}
            onSave={handleSaveDraft}
            onCancel={() => setEditingDraft(null)}
          />
          {state.feedback.text && (
            <p
              className={`nx-jb-feedback${state.feedback.failed ? " is-failed" : ""}`}
              role={state.feedback.failed ? "alert" : "status"}
            >
              {state.feedback.text}
            </p>
          )}
        </aside>
      );
    }

    if (state.status === "loading" || state.status === "idle") {
      return (
        <aside className="nx-jb-sd" aria-label="Job details loading" data-testid="jobs-detail-skeleton">
          <div className="nx-jb-skel-line nx-jb-skel-line-title" />
          <div className="nx-jb-skel-line nx-jb-skel-line-sub" />
          <div className="nx-jb-skel-stack">
            <div className="nx-jb-skel-line" />
            <div className="nx-jb-skel-line" />
            <div className="nx-jb-skel-line" />
          </div>
        </aside>
      );
    }

    if (state.status === "unavailable") {
      return (
        <aside className="nx-jb-sd" aria-label="Job details unavailable">
          <p className="nx-jb-sm">{state.error ?? "Jobs could not be read right now."}</p>
        </aside>
      );
    }

    const detail = model.selectedDetail;
    if (!detail) {
      return (
        <aside className="nx-jb-sd" aria-label="Job details" data-testid="jobs-detail-empty">
          <p className="nx-jb-sm">No job selected.</p>
        </aside>
      );
    }

    const { job } = detail;
    const runningNow = isPending("run", job.id);
    const togglingNow = isPending("toggle", job.id);
    const deletingNow = isPending("delete", job.id);
    const adoptingNow = isPending("adopt", job.id);

    return (
      <aside className="nx-jb-sd" aria-label={`Details for ${job.name}`} data-testid="jobs-detail-card">
        <div>
          <h2 className="nx-jb-j">{job.name}</h2>
          {job.description && <p className="nx-jb-desc">{job.description}</p>}
          {job.attention && (
            <p className="nx-jb-warn-banner" role="status">
              {job.attention}
            </p>
          )}
        </div>

        {detail.steps.length > 0 && (
          <ol className="nx-jb-st">
            {detail.steps.map((step) => (
              <li key={step.kind} className={step.kind === "gate" ? "is-gate" : undefined}>
                <small>{step.label}</small>
                <span>{step.text}</span>
              </li>
            ))}
          </ol>
        )}

        {detail.said && (
          <p className={`nx-jb-saidl${detail.steps.length === 0 ? " is-first" : ""}`}>
            {detail.said.map((part, index) =>
              part.strong ? <b key={index}>{part.text}</b> : <span key={index}>{part.text}</span>,
            )}
          </p>
        )}

        <div className="nx-jb-go">
          {detail.canRun && (
            <button
              type="button"
              className="nx-jb-btn nx-jb-btn-key"
              disabled={state.busy}
              onClick={() => void commands.runJob(job.id, job.name)}
            >
              {runningNow
                ? job.kind === "reminder"
                  ? "Reminding…"
                  : "Looking…"
                : detail.runActionLabel}
            </button>
          )}
          {detail.canToggle && (
            <button
              type="button"
              className="nx-jb-btn"
              disabled={state.busy}
              onClick={() =>
                void commands.toggleJobEnabled(job.id, job.enabled === false, job.name)
              }
            >
              {togglingNow
                ? job.enabled === false
                  ? "Resuming…"
                  : "Pausing…"
                : detail.toggleActionLabel}
            </button>
          )}
          {detail.canEdit && (
            <button
              type="button"
              className="nx-jb-btn"
              disabled={state.busy}
              onClick={() => openEditJobEditor(job)}
            >
              Edit
            </button>
          )}
          {detail.canDelete && (
            <Popover open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="nx-jb-btn nx-jb-btn-quiet"
                  aria-label="Delete job"
                  title="Delete"
                  disabled={state.busy}
                >
                  <Trash2 aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="nx-jb-pop nx-jb-pop-compact" align="end" sideOffset={6}>
                <p className="nx-jb-pop-note">
                  Delete “{job.name}”? Its schedule stops right away.
                </p>
                <button
                  type="button"
                  className="nx-jb-pop-item nx-jb-btn-danger"
                  disabled={state.busy}
                  onClick={() => {
                    setDeleteConfirmOpen(false);
                    void commands.removeJob(job.id, job.name);
                  }}
                >
                  {deletingNow ? "Deleting…" : "Delete this job"}
                </button>
              </PopoverContent>
            </Popover>
          )}
          {detail.canAdopt &&
            (owners.length > 0 ? (
              <Popover open={adoptMenuOpen} onOpenChange={setAdoptMenuOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="nx-jb-btn nx-jb-btn-key"
                    disabled={state.busy}
                  >
                    {adoptingNow ? "Adopting…" : "Adopt into Nexus"}
                  </button>
                </PopoverTrigger>
                <PopoverContent className="nx-jb-pop nx-jb-pop-compact" align="start" sideOffset={6}>
                  <p className="nx-jb-pop-note">Choose who owns this job once Nexus manages it.</p>
                  <div className="nx-jb-pop-list">
                    <button
                      type="button"
                      className="nx-jb-pop-item"
                      onClick={() => {
                        setAdoptMenuOpen(false);
                        void commands.adoptJob({ loopId: job.id, title: job.name, ownerId: null });
                      }}
                    >
                      <span className="nx-jb-cut">You (person)</span>
                    </button>
                    {owners.map((owner) => (
                      <button
                        key={owner.agentId}
                        type="button"
                        className="nx-jb-pop-item"
                        onClick={() => {
                          setAdoptMenuOpen(false);
                          void commands.adoptJob({
                            loopId: job.id,
                            title: job.name,
                            ownerId: owner.agentId,
                          });
                        }}
                      >
                        <span className="nx-jb-cut">{owner.name}</span>
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            ) : (
              <button
                type="button"
                className="nx-jb-btn nx-jb-btn-key"
                disabled={state.busy}
                onClick={() =>
                  void commands.adoptJob({ loopId: job.id, title: job.name, ownerId: null })
                }
              >
                {adoptingNow ? "Adopting…" : "Adopt into Nexus"}
              </button>
            ))}
        </div>

        {detail.canAdopt && (
          <p className="nx-jb-sm nx-jb-adopt-note">
            Nexus runs it from then on. The old service is switched off and a copy of it is kept.
          </p>
        )}

        {renderBelow(detail)}
      </aside>
    );
  };

  const renderListBody = () => {
    if (state.status === "loading" || state.status === "idle") {
      return (
        <div className="nx-jb-tb" data-testid="jobs-list-skeleton">
          {Array.from({ length: 5 }, (_, idx) => (
            <div key={idx} className="nx-jb-skel-row">
              <div className="nx-jb-skel-box" />
              <div>
                <div className="nx-jb-skel-line" style={{ width: `${52 + (idx % 3) * 14}%` }} />
                <div className="nx-jb-skel-line nx-jb-skel-line-sub" />
              </div>
              <div className="nx-jb-skel-line" />
            </div>
          ))}
        </div>
      );
    }

    if (state.status === "unavailable") {
      return (
        <div className="nx-jb-tb" data-testid="jobs-list-error">
          <div className="nx-jb-empty">
            <p>{state.error ?? "Jobs could not be read right now."}</p>
            <button type="button" className="nx-jb-btn" onClick={commands.retryLoad}>
              Try again
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="nx-jb-tb" data-testid="jobs-list-view">
        {model.listGroups.length > 0 ? (
          model.listGroups.map((group) => (
            <section key={group.id} id={`jobs-group-${group.id}`} aria-label={group.title}>
              <h3>
                {group.title}
                <span>{group.totalCount}</span>
              </h3>
              {group.visibleItems.map((job) => (
                <button
                  key={job.id}
                  type="button"
                  className={`nx-jb-jr${job.isOn ? "" : " is-off"}`}
                  aria-current={job.id === state.selectedJobId ? "true" : undefined}
                  onClick={() => handleSelectJob(job.id)}
                >
                  <span className={`nx-jb-ji${job.needsLook ? " nx-jb-ji-warn" : ""}`}>
                    {jobIcon(job)}
                  </span>
                  <span style={{ minWidth: 0 }}>
                    <span className="nx-jb-nm nx-jb-cut">{job.name}</span>
                    <span className="nx-jb-sm nx-jb-cut">
                      {formatWhenWithProject(job, state.projectFilter)}
                    </span>
                  </span>
                  <span className={`nx-jb-jc${job.condition ? "" : " is-free"}`}>
                    {job.category === "scripts" ? (
                      <span className="nx-jb-cut">{job.runningLabel}</span>
                    ) : job.condition ? (
                      <>
                        <DiamondMark />
                        <span className="nx-jb-cut">only if {job.condition}</span>
                      </>
                    ) : job.managed || job.kind === "reminder" ? (
                      <span className="nx-jb-cut">every time</span>
                    ) : null}
                  </span>
                  <span className="nx-jb-jt">
                    {job.category === "scripts" ? null : job.targetKind !== "none" ? (
                      <>
                        <Identicon seed={job.targetSeed} className="nx-jb-face-sm" />
                        <span className="nx-jb-cut">{job.targetLabel}</span>
                      </>
                    ) : (
                      <span className="nx-jb-fa">{job.targetLabel}</span>
                    )}
                  </span>
                  <b>
                    {job.pushedCount !== null && job.pushedCount > 0
                      ? job.pushedCount.toLocaleString()
                      : ""}
                  </b>
                </button>
              ))}
              {group.hiddenCount > 0 && (
                <button
                  type="button"
                  className="nx-jb-more"
                  onClick={() => commands.expandGroup(group.id)}
                >
                  Show all {group.totalCount}
                </button>
              )}
            </section>
          ))
        ) : (
          <div className="nx-jb-empty" data-testid="jobs-list-empty">
            <p>
              {model.isSearching
                ? "No job found. Search looks at names, what is watched, conditions, agents and projects."
                : "No jobs here yet."}
            </p>
            {!model.isSearching && !model.offline && (
              <button
                type="button"
                className="nx-jb-btn nx-jb-btn-key"
                onClick={openNewJobEditor}
              >
                <Plus aria-hidden="true" />
                New job
              </button>
            )}
          </div>
        )}

        {model.unattachedIdentities.length > 0 && (
          <section aria-label="Script identities">
            <h3>
              Script identities
              <span>{model.unattachedIdentities.length}</span>
            </h3>
            {model.unattachedIdentities.map((identity) => (
              <div key={identity.name} className="nx-jb-ident-row">
                <span className="nx-jb-ji">
                  <ScanLine aria-hidden="true" />
                </span>
                <div className="nx-jb-ident-meta">
                  <span className="nx-jb-nm nx-jb-cut">{identity.name}</span>
                  <span className="nx-jb-sm nx-jb-cut">{identity.state}</span>
                </div>
                <IdentityActionPopover
                  identity={identity}
                  pending={isPending("identity", identity.name)}
                  disabled={state.busy || !state.canMutateIdentities}
                  identityScope={state.identityScope}
                  onConfirm={(name, action, expected) =>
                    void commands.changeIdentity(name, action, expected)
                  }
                />
              </div>
            ))}
          </section>
        )}
      </div>
    );
  };

  const renderMainContent = () => {
    if (
      state.status !== "ready" ||
      model.effectiveCategory === "all" ||
      model.effectiveViewMode === "list"
    ) {
      return (
        <div className="nx-jb-jl">
          {renderListBody()}
          {renderDetailCard()}
        </div>
      );
    }

    if (model.effectiveCategory === "conditional") {
      return (
        <div className="nx-jb-jl">
          <ConditionalLanesView
            jobs={model.conditionalFlow.jobs}
            overflowCount={model.conditionalFlow.overflowCount}
            selectedJobId={state.selectedJobId}
            projectFilter={state.projectFilter}
            onSelectJob={handleSelectJob}
            onShowAll={() => handleCategoryChange("all")}
          />
          {renderDetailCard()}
        </div>
      );
    }

    if (model.effectiveCategory === "scheduled") {
      return (
        <div className="nx-jb-sched">
          <ScheduledClockView
            clock={model.scheduledClock}
            selectedJobId={state.selectedJobId}
            projectFilter={state.projectFilter}
            nowMs={nowMs}
            onSelectJob={handleSelectJob}
            onJumpToList={() => {
              setEditingDraft(null);
              commands.jumpToListGroup("scheduled");
            }}
          />
          {renderDetailCard()}
        </div>
      );
    }

    return (
      <SubscribedWiresView
        wires={model.subscribedWires}
        selectedJobId={state.selectedJobId}
        projectFilter={state.projectFilter}
        onSelectJob={handleSelectJob}
        onJumpToList={() => {
          setEditingDraft(null);
          commands.jumpToListGroup("subscribed");
        }}
        detailSlot={renderDetailCard()}
      />
    );
  };

  if (phone) {
    const detail = looked ? model.selectedDetail : null;
    return (
      <PhoneJobs
        inProject={Boolean(projectId)} line={subtitleText}
        kinds={model.categories} kind={model.effectiveCategory} onKind={handleCategoryChange}
        query={state.searchQuery} onQuery={commands.setSearchQuery}
        problem={state.status === "unavailable" ? state.error ?? "Jobs could not be read right now." : null} retry={commands.retryLoad}
        reading={state.status === "loading" || state.status === "idle"}
        jobs={model.listGroups.flatMap((group) => group.visibleItems)} hidden={model.listGroups.filter((group) => group.hiddenCount > 0).map((group) => ({ title: group.title, count: group.totalCount, show: () => commands.expandGroup(group.id) }))}
        line2={(job) => [formatWhenWithProject(job, state.projectFilter), job.condition && `only if ${job.condition}`].filter(Boolean).join(", ")}
        icon={jobIcon} now={effectiveNowMs}
        projects={projectId ? [] : model.projectOptions.map(({ id, label, count }) => ({ id, label, count }))} project={state.projectFilter} onProject={commands.setProjectFilter}
        create={model.offline ? undefined : openNewJobEditor}
        open={(job) => { handleSelectJob(job.id); setLooked(true); }}
        looked={detail && {
          job: detail.job, steps: detail.steps, close: () => setLooked(false), busy: state.busy, below: renderBelow(detail),
          run: detail.canRun ? { label: isPending("run", detail.job.id) ? "Looking…" : detail.runActionLabel, go: () => void commands.runJob(detail.job.id, detail.job.name) } : undefined,
          toggle: detail.canToggle ? { label: detail.toggleActionLabel, go: () => void commands.toggleJobEnabled(detail.job.id, detail.job.enabled === false, detail.job.name) } : undefined,
          edit: detail.canEdit ? () => { setLooked(false); openEditJobEditor(detail.job); } : undefined,
          remove: detail.canDelete ? () => { setLooked(false); void commands.removeJob(detail.job.id, detail.job.name); } : undefined,
          adopt: detail.canAdopt ? { owners: owners.map(({ agentId, name }) => ({ id: agentId, name })), go: (ownerId) => void commands.adoptJob({ loopId: detail.job.id, title: detail.job.name, ownerId }) } : undefined,
        }}
        identities={model.unattachedIdentities.map((identity) => ({ name: identity.name, state: identity.state, control: (
          <IdentityActionPopover identity={identity} pending={isPending("identity", identity.name)} disabled={state.busy || !state.canMutateIdentities} identityScope={state.identityScope}
            onConfirm={(name, action, expected) => void commands.changeIdentity(name, action, expected)} />) }))}
        editor={editingDraft && { title: editingDraft.loopId ? editingDraft.name || "Job" : "New job", close: () => setEditingDraft(null), body: renderDetailCard() }}
      />
    );
  }

  const pictureTitle =
    model.effectiveCategory === "conditional"
      ? "Gate"
      : model.effectiveCategory === "scheduled"
        ? "Clock"
        : "Wires";

  return (
    <div ref={paneRef} className="nx-jb-page" data-alone={detailInRail || undefined} data-testid="nexus-jobs">
      <WindowList kind="lists" label="Jobs">
        <RailLines label="Jobs">
          {model.categories.map((cat) => (
            <RailLine key={cat.id} label={cat.label} count={cat.count} current={model.effectiveCategory === cat.id}
              onOpen={() => handleCategoryChange(cat.id)} />
          ))}
        </RailLines>
      </WindowList>
      <header className="nx-jb-hd">
        <h1>Jobs</h1>
        <p className="nx-jb-subtitle">
          <span>{subtitleText}</span>
          {model.offline && (
            <span className="nx-jb-offline-note">Lens cannot run its own jobs yet</span>
          )}
        </p>
        <label className="nx-jb-find">
          <Search aria-hidden="true" />
          <input
            type="text"
            value={state.searchQuery}
            placeholder="Find a job"
            aria-label="Find a job"
            onChange={(event) => commands.setSearchQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
        </label>
        {!model.offline && (
          <button
            type="button"
            className="nx-jb-btn nx-jb-btn-key"
            onClick={openNewJobEditor}
            data-testid="jobs-new-btn"
          >
            <Plus aria-hidden="true" />
            New job
          </button>
        )}
      </header>

      <div className="nx-jb-kd">
        {/* What stands in the rail is not offered a second time. */}
        {inRail ? null : <div className="nx-jb-vw" role="group" aria-label="Kind">
          {model.categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              aria-pressed={model.effectiveCategory === cat.id}
              onClick={() => handleCategoryChange(cat.id)}
              data-testid={`jobs-cat-${cat.id}`}
            >
              {cat.label}
              <b>{cat.count}</b>
            </button>
          ))}
        </div>}

        {model.showViewToggle && model.effectiveCategory !== "all" && (
          <div className="nx-jb-vw nx-jb-tg" role="group" aria-label="View">
            <button
              type="button"
              title={pictureTitle}
              aria-label={pictureTitle}
              aria-pressed={model.effectiveViewMode === "picture"}
              onClick={() => commands.setViewMode("picture")}
              data-testid="jobs-view-picture"
            >
              <CategoryGlyph category={model.effectiveCategory} />
            </button>
            <button
              type="button"
              title="List"
              aria-label="List"
              aria-pressed={model.effectiveViewMode === "list"}
              onClick={() => commands.setViewMode("list")}
              data-testid="jobs-view-list"
            >
              <List aria-hidden="true" />
            </button>
          </div>
        )}

        <Popover
          open={projectMenuOpen}
          onOpenChange={(next) => {
            setProjectMenuOpen(next);
            if (!next) setProjectMenuQuery("");
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className="nx-jb-prj"
              aria-label="Project filter"
              data-testid="jobs-project-filter"
            >
              <FolderKanban aria-hidden="true" />
              <span className="nx-jb-cut">{model.selectedProjectLabel}</span>
              <ChevronDown className="nx-jb-chev" aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <PopoverContent className="nx-jb-pop" align="end" sideOffset={6}>
            {model.projectOptions.length > 8 && (
              <input
                type="text"
                className="nx-jb-pop-search"
                value={projectMenuQuery}
                placeholder="Find project"
                aria-label="Find project"
                onChange={(event) => setProjectMenuQuery(event.target.value)}
              />
            )}
            <div className="nx-jb-pop-list">
              {filteredProjectMenu.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="nx-jb-pop-item"
                  aria-current={option.id === state.projectFilter ? "true" : undefined}
                  onClick={() => {
                    setProjectMenuOpen(false);
                    setEditingDraft(null);
                    commands.setProjectFilter(option.id);
                  }}
                >
                  <span className="nx-jb-cut">{option.label}</span>
                  <b>{option.count}</b>
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {renderMainContent()}
    </div>
  );
}

function resolveMemberForTarget(
  members: readonly NexusMember[],
  target: string,
): NexusMember | undefined {
  const cleaned = target.replace(/^agent:/, "").trim().toLowerCase();
  return members.find(
    (member) =>
      member.agentId?.toLowerCase() === cleaned ||
      member.name.toLowerCase() === cleaned,
  );
}

/** The jobs in a project's page. The phone has one list for them, wherever they stand. */
export function ProjectJobs(props: LoopsPageProps & { projectId: string }) {
  return usePhoneLayout()
    ? <JobsPageDeco backend={props.backend} projectId={props.projectId} targets={props.wakeTargets ?? props.targets} targetLabels={props.targetLabels}
      gatewayUrl={props.gatewayUrl} owners={props.owners} onOpenAgent={props.onOpenAgent} />
    : <LoopsPage {...props} />;
}

/**
 * Surface wrapper shared by the dedicated `nexus-jobs` surface and the legacy
 * `nexus` dashboard `view === "loops" | "jobs"` route. Renders the Obsidian
 * Deco Jobs page when Deco is active and preserves `LoopsPage` in classic mode.
 */
export function JobsSurfaceView({
  ui,
  initialQuery,
}: {
  ui: NexusUi;
  initialQuery?: string;
}) {
  const quiet = useQuietLayout(), deco = usePhoneLayout() || quiet;
  const snapshot = useNexusSnapshot(ui.store);
  const members = snapshot.members;
  const gateway = loopTargetGateway(snapshot);

  const targets = useMemo(
    () =>
      gateway
        ? [
            ...members.map((member) => member.name),
            ...snapshot.threads.map((thread) => thread.name),
          ]
        : [],
    [gateway, members, snapshot.threads],
  );

  const targetLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      if (member.agentId) {
        map.set(`agent:${member.agentId}`, member.name);
        map.set(member.agentId, member.name);
      }
      map.set(`agent:${member.name}`, member.name);
      map.set(member.name, member.name);
    }
    for (const thread of snapshot.threads) {
      map.set(`thread:${thread.name}`, thread.name);
    }
    return map;
  }, [members, snapshot.threads]);

  const owners = useMemo(
    () =>
      members
        .flatMap((member) =>
          member.agentId && !isRemoteMember(member) && !isHumanMember(member)
            ? [{ agentId: member.agentId, name: member.name }]
            : [],
        )
        .filter(
          (owner, index, all) =>
            all.findIndex((other) => other.agentId === owner.agentId) === index,
        ),
    [members],
  );

  const handleOpenAgent = useCallback(
    (target: string) => {
      const member = resolveMemberForTarget(members, target);
      if (member) openProfile(ui, member);
    },
    [members, ui],
  );

  if (deco) {
    return (
      <JobsPageDeco
        backend={ui.ctx.backend}
        ui={ui}
        targets={targets}
        targetLabels={targetLabels}
        gatewayUrl={gateway}
        owners={owners}
        initialQuery={initialQuery}
        onOpenAgent={handleOpenAgent}
      />
    );
  }

  return (
    <LoopsPage
      backend={ui.ctx.backend}
      ui={ui}
      initialQuery={initialQuery}
      targets={targets}
      targetLabels={targetLabels}
      gatewayUrl={gateway}
      owners={owners}
      onDashboard={() => ui.ctx.nav.openSurface("nexus", {}, { title: "Nexus" })}
      onOpenAgent={handleOpenAgent}
    />
  );
}
