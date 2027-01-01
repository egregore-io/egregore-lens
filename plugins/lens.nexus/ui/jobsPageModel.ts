/**
 * Pure model and selectors for the redesigned Jobs page (All list, Conditional
 * flow, Scheduled 24-hour clock, Subscribed wires, and detail pane).
 *
 * Strictly side-effect-free: no React, no backend calls, no DOM, no functions
 * inside returned data snapshots. Reads only real facts reported by Nexus and
 * forward-compatible bridge fields without fabricating missing numbers or text.
 */

import { timeOfDay } from "@/ui/design/utils/dayClock";
import { humanProjectName } from "@/lib/humanLabels";
import { jobCadence, jobNeedsAttention, jobSearchText, jobStatus } from "./JobParts";
import {
  humanJobName,
  humanKind,
  humanOwner,
  humanResult,
  humanScheduler,
  humanTarget,
  loopSchedule,
  type FoundJobFacts,
  type JobMessage,
  type LoopCandidate,
  type LoopKind,
  type LoopRow,
} from "./loopsApi";
import {
  attachIdentities,
  type SystemIdentity,
} from "./systemIdentities";

export type JobSourceRecord = LoopRow | LoopCandidate;

/** Facts a job may report; every one of them may be missing and is then left out. */
export type JobBridgeExtras = Readonly<
  Partial<FoundJobFacts> & { looks_24h?: number | null }
>;

/** What the icon of a job shows: the thing it watches, or what it is. */
export type JobGlyph = "mail" | "web" | "code" | "reminder" | "script";

export type SentencePart = Readonly<{ text: string; strong: boolean }>;

export type JobsCategory = "all" | "conditional" | "scheduled" | "subscribed" | "scripts";
export type JobsViewMode = "picture" | "list";
export type JobsGroupId = "attention" | "subscribed" | "scheduled" | "scripts" | "paused";
export type JobScheduleGroup = "repeating" | "set-time" | "subscribed";

export const PROJECT_FILTER_ALL = "__all__";
export const PROJECT_FILTER_NONE = "__none__";

export type ParsedSchedule24h = Readonly<{
  ticks24h: readonly number[];
  runsPerDay: number;
  scheduleGroup: JobScheduleGroup;
}>;

export type JobItemModel = Readonly<{
  id: string;
  rawName: string;
  name: string;
  kind: LoopKind;
  kindLabel: string;
  origin: JobSourceRecord["origin"];
  managed: boolean;
  canManage: boolean;
  enabled: boolean | null;
  isOn: boolean;
  attention: string | null;
  needsLook: boolean;
  /** Every job is in exactly one of these; a condition comes on top. */
  category: "subscribed" | "scheduled" | "scripts";
  /** "Running since 9:20" or "Stopped", for a program that simply runs. */
  runningLabel: string;
  scheduleGroup: JobScheduleGroup;
  condition: string | null;
  sourceLabel: string | null;
  description: string | null;
  glyph: JobGlyph;
  /** It tells somebody, but nothing says whom. */
  recipientUnknown: boolean;
  /** The last messages it sent, newest first; null when that is not known. */
  messages: readonly JobMessage[] | null;
  /** When it sent something in the last day; empty when that is not known. */
  pushedAt: readonly string[];
  script: string | null;
  whenLabel: string;
  cadenceLabel: string;
  scheduleRaw: string | null;
  ticks24h: readonly number[];
  runsPerDay: number;
  nextRunAt: string | null;
  secondsUntilNext: number | null;
  lastRunAt: string | null;
  lastRunLabel: string;
  resultLabel: string;
  statusLabel: string;
  statusTone: "good" | "warning" | "danger" | "default";
  targetToken: string | null;
  targetLabel: string;
  targetKind: "agent" | "thread" | "none";
  targetSeed: string;
  ownerLabel: string;
  delivery: "wake" | "quiet" | null;
  projectId: string | null;
  projectLabel: string | null;
  command: string | null;
  unit: string | null;
  schedulerLabel: string;
  allowedActors: readonly string[];
  pushedCount: number | null;
  looksCount: number | null;
  identity: SystemIdentity | null;
  searchText: string;
  raw: JobSourceRecord;
}>;

export type JobsCategoryCount = Readonly<{
  id: JobsCategory;
  label: string;
  count: number;
}>;

export type JobsProjectOption = Readonly<{
  id: string;
  label: string;
  count: number;
}>;

export type JobsListGroup = Readonly<{
  id: JobsGroupId;
  title: string;
  totalCount: number;
  visibleItems: readonly JobItemModel[];
  hiddenCount: number;
  expanded: boolean;
}>;

export type ScheduledClockRing = Readonly<{
  job: JobItemModel;
  ticks24h: readonly number[];
  runsPerDay: number;
}>;

export type ScheduledClockModel = Readonly<{
  rings: readonly ScheduledClockRing[];
  overflowJobs: readonly JobItemModel[];
  overflowCount: number;
  outerBandDensity: readonly number[];
  legendRepeating: readonly JobItemModel[];
  legendSetTime: readonly JobItemModel[];
  nextJob: JobItemModel | null;
  nextTimeLabel: string;
}>;

export type SubscribedRecipient = Readonly<{
  key: string;
  label: string;
  kind: "agent" | "thread";
  seed: string;
  targetToken: string;
  jobCount: number;
  /** Null as soon as one of its jobs does not say what it sent. */
  pushedCount: number | null;
}>;

export type SubscribedWiresModel = Readonly<{
  jobs: readonly JobItemModel[];
  overflowCount: number;
  recipients: readonly SubscribedRecipient[];
  hasUnknown: boolean;
  hasLogOnly: boolean;
}>;

export type ConditionalFlowModel = Readonly<{
  jobs: readonly JobItemModel[];
  overflowCount: number;
}>;

export type JobDetailStep = Readonly<{
  kind: "when" | "gate" | "then";
  label: string;
  text: string;
}>;

export type SelectedJobDetailModel = Readonly<{
  job: JobItemModel;
  steps: readonly JobDetailStep[];
  canRun: boolean;
  canToggle: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canAdopt: boolean;
  runActionLabel: string;
  toggleActionLabel: string;
  /** One sentence of what it did, in parts so the number can stand out. */
  said: readonly SentencePart[] | null;
  canEditText: string;
}>;

export type JobsPageModelInput = Readonly<{
  loops: readonly LoopRow[];
  candidates: readonly LoopCandidate[];
  identities: readonly SystemIdentity[];
  companionReady: boolean | null;
  scheduler: LoopRow["scheduler"] | null;
  targetLabels?: ReadonlyMap<string, string>;
  projectLabels?: ReadonlyMap<string, string>;
  category: JobsCategory;
  viewMode: JobsViewMode;
  projectFilter: string;
  searchQuery: string;
  selectedJobId: string | null;
  expandedGroups: ReadonlySet<JobsGroupId>;
  narrow?: boolean;
  compactHeight?: boolean;
  nowMs: number;
}>;

export type JobsPageModel = Readonly<{
  headerSummary: string;
  activeCount: number;
  pausedCount: number;
  needsLookCount: number;
  offline: boolean;
  effectiveCategory: JobsCategory;
  effectiveViewMode: JobsViewMode;
  showViewToggle: boolean;
  isSearching: boolean;
  categories: readonly JobsCategoryCount[];
  projectOptions: readonly JobsProjectOption[];
  selectedProjectLabel: string;
  allItems: readonly JobItemModel[];
  matchedItems: readonly JobItemModel[];
  listGroups: readonly JobsListGroup[];
  scheduledClock: ScheduledClockModel;
  subscribedWires: SubscribedWiresModel;
  conditionalFlow: ConditionalFlowModel;
  selectedJob: JobItemModel | null;
  selectedDetail: SelectedJobDetailModel | null;
  unattachedIdentities: readonly SystemIdentity[];
}>;

const MAX_DIAL_TICKS = 240;
const FOLD_THRESHOLD = 13;
const FOLD_VISIBLE = 8;

function evenlySpacedTicks(count: number): readonly number[] {
  const capped = Math.max(1, Math.min(MAX_DIAL_TICKS, Math.round(count)));
  const out: number[] = [];
  for (let i = 0; i < capped; i += 1) {
    out.push((i / capped) * 24);
  }
  return out;
}

function parseClockHour(hourStr: string, minStr: string, ampm?: string): number {
  let hour = Number(hourStr);
  const minute = Number(minStr);
  const suffix = ampm?.toUpperCase();
  if (suffix === "AM") {
    hour = hour % 12;
  } else if (suffix === "PM") {
    hour = (hour % 12) + 12;
  }
  return ((hour % 24) + 24) % 24 + minute / 60;
}

/**
 * Pure 24-hour schedule parser for the Scheduled concentric-ring clock.
 * Returns real deterministic hour ticks in `[0, 24)` and run frequency per day
 * when the schedule expression is understood; never fabricates ticks.
 */
export function parseSchedule24h(
  schedule: string | null | undefined,
): ParsedSchedule24h {
  if (schedule === null || schedule === undefined) {
    return { ticks24h: [], runsPerDay: 0, scheduleGroup: "subscribed" };
  }
  const raw = schedule.trim();
  if (!raw) {
    return { ticks24h: [], runsPerDay: 1, scheduleGroup: "set-time" };
  }

  // Unwrap systemd OnCalendar= / OnUnitActiveSec=
  const onCal = /^OnCalendar\s*=\s*(.+)$/i.exec(raw);
  if (onCal) return parseSchedule24h(onCal[1]);

  const onSec = /^On(?:Unit)?ActiveSec\s*=\s*(\d+)\s*([a-z]+)$/i.exec(raw);
  if (onSec) {
    const amount = Math.max(1, Number(onSec[1]));
    const unit = onSec[2]!.toLowerCase();
    if (unit.startsWith("s")) {
      const perDay = Math.max(1, Math.round(86400 / amount));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
    if (unit.startsWith("m")) {
      const perDay = Math.max(1, Math.round(1440 / amount));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
    if (unit.startsWith("h")) {
      const perDay = Math.max(1, Math.round(24 / amount));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
    if (unit.startsWith("d")) {
      return { ticks24h: [0], runsPerDay: 1, scheduleGroup: "set-time" };
    }
  }

  const lower = raw.toLowerCase();
  if (lower === "hourly" || lower === "@hourly" || lower === "every hour") {
    return { ticks24h: evenlySpacedTicks(24), runsPerDay: 24, scheduleGroup: "repeating" };
  }
  if (lower === "daily" || lower === "@daily" || lower === "@midnight" || lower === "every day") {
    return { ticks24h: [0], runsPerDay: 1, scheduleGroup: "set-time" };
  }
  if (lower === "weekly" || lower === "@weekly" || lower === "every week") {
    return { ticks24h: [0], runsPerDay: 1, scheduleGroup: "set-time" };
  }
  if (lower === "monthly" || lower === "@monthly" || lower === "every month") {
    return { ticks24h: [0], runsPerDay: 1, scheduleGroup: "set-time" };
  }

  // Human-readable forms ("Every 15 minutes", "Every hour at :30", "Daily at 9:00 AM")
  const everyUnit = /^every\s+(?:(\d+)\s+)?(second|seconds|sec|secs|minute|minutes|min|mins|hour|hours|hr|hrs|half\s+hour)$/i.exec(raw);
  if (everyUnit) {
    const unit = everyUnit[2]!.toLowerCase();
    if (unit.includes("half")) {
      return { ticks24h: evenlySpacedTicks(48), runsPerDay: 48, scheduleGroup: "repeating" };
    }
    const n = Math.max(1, Number(everyUnit[1] ?? "1"));
    if (unit.startsWith("s")) {
      const perDay = Math.max(1, Math.round(86400 / n));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
    if (unit.startsWith("m")) {
      const perDay = Math.max(1, Math.round(1440 / n));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
    if (unit.startsWith("h")) {
      const perDay = Math.max(1, Math.round(24 / n));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
  }

  const everyHourAt = /^every\s+hour\s+at\s+:(\d{1,2})$/i.exec(raw);
  if (everyHourAt) {
    const minute = Number(everyHourAt[1]);
    const ticks = Array.from({ length: 24 }, (_, h) => h + minute / 60);
    return { ticks24h: ticks, runsPerDay: 24, scheduleGroup: "repeating" };
  }

  // Systemd repeating expressions
  const minStep = /^(?:\*-\*-\*\s+)?\*:0\/(\d+):00$/.exec(raw);
  if (minStep) {
    const step = Math.max(1, Number(minStep[1]));
    const perDay = Math.max(1, Math.round(1440 / step));
    return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
  }
  const minuteList = /^(?:\*-\*-\*\s+)?\*:([0-5]\d(?:,[0-5]\d)+):00$/.exec(raw);
  if (minuteList) {
    const mins = minuteList[1]!.split(",").map(Number);
    const ticks: number[] = [];
    for (let h = 0; h < 24; h += 1) {
      for (const m of mins) ticks.push(h + m / 60);
    }
    return { ticks24h: ticks, runsPerDay: ticks.length, scheduleGroup: "repeating" };
  }
  if (/^\*-\*-\*\s+\*:\*:[0-5]\d$/.exec(raw)) {
    return { ticks24h: evenlySpacedTicks(1440), runsPerDay: 1440, scheduleGroup: "repeating" };
  }
  const sysHourly = /^\*-\*-\*\s+\*:([0-5]\d):00$/.exec(raw);
  if (sysHourly) {
    const m = Number(sysHourly[1]);
    return {
      ticks24h: Array.from({ length: 24 }, (_, h) => h + m / 60),
      runsPerDay: 24,
      scheduleGroup: "repeating",
    };
  }
  const sysDaily = /^\*-\*-\*\s+((?:[01]\d|2[0-3])(?:,(?:[01]\d|2[0-3]))*):([0-5]\d):00$/.exec(raw);
  if (sysDaily) {
    const m = Number(sysDaily[2]);
    const hours = sysDaily[1]!.split(",").map((h) => Number(h) + m / 60);
    return {
      ticks24h: hours,
      runsPerDay: hours.length,
      scheduleGroup: hours.length > 2 ? "repeating" : "set-time",
    };
  }

  const everyHours = /^(?:\*-\*-\*\s+)?0{1,2}\/(\d+):([0-5]\d)(?::00)?$/.exec(raw);
  if (everyHours) {
    const step = Math.max(1, Number(everyHours[1]));
    const ticks: number[] = [];
    for (let h = 0; h < 24; h += step) ticks.push(h + Number(everyHours[2]) / 60);
    return {
      ticks24h: ticks,
      runsPerDay: ticks.length,
      scheduleGroup: ticks.length > 2 ? "repeating" : "set-time",
    };
  }

  // Human daily / weekly / bare time ("Daily at 09:00, 18:00", "Daily at 9:00 AM", "Mondays at 18:00")
  const atMatches = [...raw.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)(?:\s*(AM|PM))?\b/gi)];
  if (atMatches.length > 0) {
    const ticks = atMatches.map((m) => parseClockHour(m[1]!, m[2]!, m[3]));
    return {
      ticks24h: ticks,
      runsPerDay: ticks.length,
      scheduleGroup: ticks.length > 2 ? "repeating" : "set-time",
    };
  }

  // Standard 5-field cron: m h dom mon dow
  const cron = raw.split(/\s+/);
  if (cron.length === 5) {
    const [min, hr] = cron as [string, string, string, string, string];
    if (min === "*" && hr === "*") {
      return { ticks24h: evenlySpacedTicks(1440), runsPerDay: 1440, scheduleGroup: "repeating" };
    }
    const minCronStep = /^\*\/(\d+)$/.exec(min);
    if (minCronStep && hr === "*") {
      const perDay = Math.max(1, Math.round(1440 / Math.max(1, Number(minCronStep[1]))));
      return { ticks24h: evenlySpacedTicks(perDay), runsPerDay: perDay, scheduleGroup: "repeating" };
    }
    const hrCronStep = /^\*\/(\d+)$/.exec(hr);
    if (/^\d+$/.test(min) && hrCronStep) {
      const step = Math.max(1, Number(hrCronStep[1]));
      const m = Number(min);
      const ticks: number[] = [];
      for (let h = 0; h < 24; h += step) ticks.push(h + m / 60);
      return { ticks24h: ticks, runsPerDay: ticks.length, scheduleGroup: "repeating" };
    }
    if (/^\d+$/.test(min) && hr === "*") {
      const m = Number(min);
      return {
        ticks24h: Array.from({ length: 24 }, (_, h) => h + m / 60),
        runsPerDay: 24,
        scheduleGroup: "repeating",
      };
    }
    if (/^\d+$/.test(min) && /^\d+$/.test(hr)) {
      return {
        ticks24h: [Number(hr) + Number(min) / 60],
        runsPerDay: 1,
        scheduleGroup: "set-time",
      };
    }
  }

  return { ticks24h: [0], runsPerDay: 1, scheduleGroup: "set-time" };
}

/** The runs after which something was really sent, as places in `ticks24h`. */
export function ticksThatSent(ticks24h: readonly number[], pushedAt: readonly string[]): ReadonlySet<number> {
  const found = new Set<number>();
  if (ticks24h.length === 0) return found;
  const order = ticks24h.map((hour, place) => ({ hour, place })).sort((a, b) => a.hour - b.hour);
  for (const text of pushedAt) {
    const at = new Date(text);
    if (Number.isNaN(at.getTime())) continue;
    const hour = at.getHours() + at.getMinutes() / 60 + at.getSeconds() / 3600;
    // A message goes out just after its run; before the first run of the day it belongs to the last one.
    let run = order[order.length - 1]!;
    for (const tick of order) {
      if (tick.hour > hour) break;
      run = tick;
    }
    found.add(run.place);
  }
  return found;
}

function friendlyProjectLabel(
  projectId: string | null | undefined,
  projectLabels: ReadonlyMap<string, string> | undefined,
  knownProjectIds: readonly string[],
): string | null {
  if (!projectId) return null;
  const mapped = projectLabels?.get(projectId);
  if (mapped) return mapped;
  if (/^[0-9a-f]{32}$/i.test(projectId)) {
    const idx = knownProjectIds.indexOf(projectId);
    return idx >= 0 ? `Project ${idx + 1}` : "Project";
  }
  return projectId;
}

const GLYPH_WORDS: readonly (readonly [JobGlyph, RegExp])[] = [
  ["mail", /\b(?:g?mail|e-?mail|inbox)\b/i],
  ["code", /\b(?:git(?:hub|lab)?|pull requests?|prs?)\b/i],
  ["web", /\b(?:linkedin|web|website)\b/i],
];

/** The icon follows the declared source; without one, the job's own words. */
function jobGlyph(kind: LoopKind, sourceLabel: string | null, words: string): JobGlyph {
  if (kind === "reminder") return "reminder";
  const text = sourceLabel ?? words;
  return GLYPH_WORDS.find(([, pattern]) => pattern.test(text))?.[0] ?? "script";
}

/** "9:20" today, "25 Dec, 9:20" on another day. */
export function clockTime(iso: string | null, nowMs: number): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return "";
  const at = new Date(ms);
  const time = timeOfDay(at, { hour: "numeric", minute: "2-digit" }, "en-GB");
  if (at.toDateString() === new Date(nowMs).toDateString()) return time;
  return `${at.getDate()} ${at.toLocaleString("en-US", { month: "short" })}, ${time}`;
}

export function normalizeJobItem(
  job: JobSourceRecord,
  options: Readonly<{
    targetLabels?: ReadonlyMap<string, string>;
    projectLabels?: ReadonlyMap<string, string>;
    knownProjectIds: readonly string[];
    identity: SystemIdentity | null;
    nowMs: number;
  }>,
): JobItemModel {
  const extras = job as JobSourceRecord & JobBridgeExtras;
  const managed = job.origin === "managed";
  const alwaysOn = job.kind === "watcher" || job.schedule === null;
  const parsed = alwaysOn
    ? { ticks24h: [] as readonly number[], runsPerDay: 0, scheduleGroup: "subscribed" as const }
    : parseSchedule24h(job.schedule);
  const target = humanTarget(job.target, options.targetLabels);
  const projectId = managed && job.project ? job.project : null;
  const projectLabel = friendlyProjectLabel(
    projectId,
    options.projectLabels,
    options.knownProjectIds,
  );
  const status = jobStatus(job);
  const identityMap = options.identity ? new Map([[job.id, options.identity]]) : undefined;
  const needsLook = jobNeedsAttention(job, identityMap);
  const nextMs = job.next_run ? Date.parse(job.next_run) : Number.NaN;
  const secondsUntilNext =
    job.enabled === true && Number.isFinite(nextMs)
      ? Math.max(0, (nextMs - options.nowMs) / 1000)
      : null;

  const condition =
    typeof extras.condition === "string" && extras.condition.trim().length > 0
      ? extras.condition.trim()
      : null;
  const sourceLabel =
    typeof extras.source_label === "string" && extras.source_label.trim().length > 0
      ? extras.source_label.trim()
      : null;
  const description =
    typeof extras.description === "string" && extras.description.trim().length > 0
      ? extras.description.trim()
      : null;
  const pushedCount =
    typeof extras.pushed_24h === "number" && Number.isFinite(extras.pushed_24h) && extras.pushed_24h >= 0
      ? Math.round(extras.pushed_24h)
      : null;
  const looksCount =
    typeof extras.looks_24h === "number" && Number.isFinite(extras.looks_24h) && extras.looks_24h >= 0
      ? Math.round(extras.looks_24h)
      : null;

function normalize24hScheduleText(text: string): string {
  return text.replace(
    /\b(\d{1,2}):([0-5]\d)\s*(AM|PM)\b/gi,
    (_match, rawH: string, mm: string, rawSuffix: string) => {
      const h = Number.parseInt(rawH, 10);
      const suffix = rawSuffix.toUpperCase();
      const h24 = suffix === "AM" ? (h === 12 ? 0 : h) : h === 12 ? 12 : h + 12;
      return `${h24}:${mm}`;
    },
  );
}

  const category = !alwaysOn
    ? "scheduled"
    : (job.listens ?? Boolean(sourceLabel || target.kind !== "none"))
      ? "subscribed"
      : "scripts";
  const running = job.running ?? (alwaysOn ? job.enabled : null);
  const since = clockTime(
    job.since ?? (running && job.enabled ? job.last_run : null),
    options.nowMs,
  );
  const runningLabel =
    running === null
      ? "Not known"
      : `${running ? "Running" : "Stopped"}${since ? ` since ${since}` : ""}`;

  const whenBase = alwaysOn
    ? sourceLabel
      ? `Subscribed to ${sourceLabel}`
      : description?.replace(/\.$/, "") ?? "Always on"
    : normalize24hScheduleText(loopSchedule(job.schedule) || "Scheduled");

  const recipientUnknown = target.kind === "none" && extras.tells === "unknown";
  const messages = Array.isArray(extras.messages) ? extras.messages : null;
  const name = humanJobName(job);

  const extraSearch = [
    condition,
    sourceLabel,
    description,
    projectLabel,
    category,
    condition ? "conditional" : "",
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return {
    id: job.id,
    rawName: job.name,
    name,
    kind: job.kind,
    kindLabel: humanKind(job.kind),
    origin: job.origin,
    managed,
    canManage: managed ? job.can_manage !== false : false,
    enabled: job.enabled,
    isOn: job.enabled === true,
    attention: job.attention,
    needsLook,
    category,
    runningLabel,
    scheduleGroup: parsed.scheduleGroup,
    condition,
    sourceLabel,
    description,
    glyph: jobGlyph(job.kind, sourceLabel, `${name} ${description ?? ""}`),
    recipientUnknown,
    messages,
    pushedAt: Array.isArray(extras.pushed_at) ? extras.pushed_at : [],
    script: extras.script?.trim() || null,
    whenLabel: whenBase,
    cadenceLabel: jobCadence(job),
    scheduleRaw: job.schedule,
    ticks24h: parsed.ticks24h,
    runsPerDay: parsed.runsPerDay,
    nextRunAt: job.next_run,
    secondsUntilNext,
    lastRunAt: job.last_run,
    lastRunLabel: clockTime(job.last_run, options.nowMs),
    resultLabel: humanResult(job.result),
    statusLabel: options.identity?.state === "revoked" ? "Revoked" : status.label,
    statusTone:
      options.identity?.state === "revoked"
        ? "danger"
        : status.tone === "strong"
          ? "default"
          : status.tone,
    targetToken: job.target,
    targetLabel: target.kind === "none" ? (recipientUnknown ? "not known" : "nobody") : target.label,
    targetKind: target.kind,
    targetSeed: target.seed,
    ownerLabel: humanOwner(job, options.targetLabels),
    delivery: managed ? job.delivery : null,
    projectId,
    projectLabel,
    command: managed ? job.command : null,
    unit: job.unit,
    schedulerLabel: humanScheduler(job.origin, managed ? job.scheduler : undefined),
    allowedActors: managed ? (job.allowed_actors ?? []) : [],
    pushedCount,
    looksCount,
    identity: options.identity,
    searchText: `${jobSearchText(job, options.targetLabels, options.identity ?? undefined)} ${extraSearch}`.trim(),
    raw: job,
  };
}

function matchesCategory(item: JobItemModel, category: JobsCategory): boolean {
  if (category === "all") return true;
  if (category === "conditional") return Boolean(item.condition);
  if (category === "scheduled") return item.category === "scheduled";
  return item.category === category;
}

function selectWithPriorityCap(
  items: readonly JobItemModel[],
  limit: number,
  selectedJobId: string | null,
): { kept: JobItemModel[]; overflow: JobItemModel[] } {
  if (items.length <= limit) {
    return { kept: [...items], overflow: [] };
  }
  const kept = items.slice(0, limit);
  const selected = selectedJobId
    ? items.find((item) => item.id === selectedJobId)
    : undefined;
  if (selected && !kept.some((item) => item.id === selected.id)) {
    kept[kept.length - 1] = selected;
  }
  const keptIds = new Set(kept.map((item) => item.id));
  const overflow = items.filter((item) => !keptIds.has(item.id));
  return { kept, overflow };
}

export function selectScheduledClockModel(
  scheduledItems: readonly JobItemModel[],
  selectedJobId: string | null,
  narrow: boolean,
  nowMs: number,
): ScheduledClockModel {
  const maxRings = scheduledItems.length > 11 ? (narrow ? 5 : 7) : 8;
  const prioritized = [...scheduledItems].sort((a, b) => {
    if (a.isOn !== b.isOn) return a.isOn ? -1 : 1;
    if (a.needsLook !== b.needsLook) return a.needsLook ? -1 : 1;
    const aNext = a.secondsUntilNext ?? Number.POSITIVE_INFINITY;
    const bNext = b.secondsUntilNext ?? Number.POSITIVE_INFINITY;
    if (aNext !== bNext) return aNext - bNext;
    return a.name.localeCompare(b.name);
  });

  const { kept, overflow } = selectWithPriorityCap(
    prioritized,
    maxRings,
    selectedJobId,
  );

  // Order rings from fewest runs/day (outermost) to most runs/day (innermost)
  const ordered = [...kept].sort(
    (a, b) => a.runsPerDay - b.runsPerDay || a.name.localeCompare(b.name),
  );

  const outerBandDensity = new Array<number>(48).fill(0);
  for (const job of overflow) {
    if (!job.isOn) continue;
    for (const hour of job.ticks24h) {
      const bucket = Math.floor((((hour % 24) + 24) % 24) * 2) % 48;
      outerBandDensity[bucket] = (outerBandDensity[bucket] ?? 0) + 1;
    }
  }

  const nextJob =
    scheduledItems
      .filter((item) => item.isOn && item.secondsUntilNext !== null)
      .sort(
        (a, b) =>
          (a.secondsUntilNext ?? Number.POSITIVE_INFINITY) -
          (b.secondsUntilNext ?? Number.POSITIVE_INFINITY),
      )[0] ?? null;

  const legendRepeating = ordered
    .filter((item) => item.scheduleGroup === "repeating")
    .reverse();
  const legendSetTime = ordered
    .filter((item) => item.scheduleGroup === "set-time")
    .reverse();

  return {
    rings: ordered.map((job) => ({
      job,
      ticks24h: job.ticks24h,
      runsPerDay: job.runsPerDay,
    })),
    overflowJobs: overflow,
    overflowCount: overflow.length,
    outerBandDensity,
    legendRepeating,
    legendSetTime,
    nextJob,
    nextTimeLabel: nextJob
      ? clockTime(nextJob.nextRunAt, nowMs)
      : "",
  };
}

export const WIRE_END_UNKNOWN = "__unknown__";
export const WIRE_END_LOG = "__log__";

/** Where the wire of a job ends. */
export function wireTargetKey(job: JobItemModel): string {
  if (job.targetKind !== "none" && job.targetToken) {
    return `${job.targetKind}:${job.targetLabel.toLowerCase()}`;
  }
  return job.recipientUnknown ? WIRE_END_UNKNOWN : WIRE_END_LOG;
}

function wireEndRank(key: string): number {
  return key === WIRE_END_LOG ? 2 : key === WIRE_END_UNKNOWN ? 1 : 0;
}

export function selectSubscribedWiresModel(
  subscribedItems: readonly JobItemModel[],
  selectedJobId: string | null,
): SubscribedWiresModel {
  const prioritized = [...subscribedItems].sort((a, b) => {
    if (a.isOn !== b.isOn) return a.isOn ? -1 : 1;
    if (a.needsLook !== b.needsLook) return a.needsLook ? -1 : 1;
    const aPushed = a.pushedCount ?? -1;
    const bPushed = b.pushedCount ?? -1;
    if (aPushed !== bPushed) return bPushed - aPushed;
    return a.name.localeCompare(b.name);
  });

  const { kept, overflow } = selectWithPriorityCap(
    prioritized,
    8,
    selectedJobId,
  );

  // Rows that tell the same recipient stand together, in the order the
  // recipients are drawn, so no wire has to cross another.
  const order = [...new Set(kept.map(wireTargetKey))].sort(
    (a, b) => wireEndRank(a) - wireEndRank(b),
  );
  const jobs = order.flatMap((key) => kept.filter((job) => wireTargetKey(job) === key));

  const recipients = order.flatMap((key): SubscribedRecipient[] => {
    const first = kept.find((job) => wireTargetKey(job) === key);
    if (!first || first.targetKind === "none" || !first.targetToken) return [];
    const told = subscribedItems.filter((job) => job.isOn && wireTargetKey(job) === key);
    const known = told.length > 0 && told.every((job) => job.pushedCount !== null);
    return [
      {
        key,
        label: first.targetLabel,
        kind: first.targetKind,
        seed: first.targetSeed,
        targetToken: first.targetToken,
        jobCount: subscribedItems.filter((job) => wireTargetKey(job) === key).length,
        pushedCount: known ? told.reduce((sum, job) => sum + (job.pushedCount ?? 0), 0) : null,
      },
    ];
  });

  return {
    jobs,
    overflowCount: overflow.length,
    recipients,
    hasUnknown: order.includes(WIRE_END_UNKNOWN),
    hasLogOnly: order.includes(WIRE_END_LOG),
  };
}

export function selectConditionalFlowModel(
  conditionalItems: readonly JobItemModel[],
  selectedJobId: string | null,
  compactHeight: boolean,
): ConditionalFlowModel {
  const limit = compactHeight ? 9 : 11;
  const prioritized = [...conditionalItems].sort((a, b) => {
    if (a.isOn !== b.isOn) return a.isOn ? -1 : 1;
    if (a.needsLook !== b.needsLook) return a.needsLook ? -1 : 1;
    const aRate = (a.pushedCount ?? 0) / Math.max(1, a.looksCount ?? 60);
    const bRate = (b.pushedCount ?? 0) / Math.max(1, b.looksCount ?? 60);
    if (aRate !== bRate) return bRate - aRate;
    return a.name.localeCompare(b.name);
  });

  const { kept, overflow } = selectWithPriorityCap(
    prioritized,
    limit,
    selectedJobId,
  );
  return {
    jobs: kept,
    overflowCount: overflow.length,
  };
}

export function buildJobSteps(job: JobItemModel): readonly JobDetailStep[] {
  // Nothing is watched and nobody is told, so there are no steps to draw.
  if (job.category === "scripts") return [];
  const steps: JobDetailStep[] = [];
  if (job.category === "scheduled") {
    steps.push(
      job.sourceLabel
        ? {
            kind: "when",
            label: "Looks at",
            text: `${job.sourceLabel}, ${job.whenLabel.charAt(0).toLowerCase()}${job.whenLabel.slice(1)}`,
          }
        : { kind: "when", label: "When", text: job.whenLabel },
    );
  } else if (job.sourceLabel) {
    steps.push({ kind: "when", label: "Subscribed to", text: job.sourceLabel });
  }
  if (job.condition) steps.push({ kind: "gate", label: "Only if", text: job.condition });
  steps.push({ kind: "then", label: "Then", text: thenText(job) });
  return steps;
}

function thenText(job: JobItemModel): string {
  if (job.recipientUnknown) return "sends a message, its script decides to whom";
  if (job.targetKind === "none") return "writes only to its log";
  const verb = job.kind === "reminder" ? "reminds" : "tells";
  const how =
    job.delivery === "wake"
      ? " and wakes it"
      : job.delivery === "quiet"
        ? ", without waking it"
        : "";
  return `${verb} ${job.targetLabel}${how}`;
}

function times(count: number): string {
  return count === 0 ? "not once" : count === 1 ? "once" : `${count.toLocaleString("en-US")} times`;
}

/** One sentence of what the job did, from what is known and nothing else. */
export function jobSaid(job: JobItemModel): readonly SentencePart[] | null {
  const plain = (text: string): SentencePart => ({ text, strong: false });
  if (job.category === "scripts") {
    if (job.runningLabel.startsWith("Running")) return [plain(`It ${job.runningLabel === "Running" ? "is" : "has been"} r${job.runningLabel.slice(1)}.`)];
    if (job.runningLabel.startsWith("Stopped")) return [plain(`It ${job.runningLabel === "Stopped" ? "is" : "has been"} s${job.runningLabel.slice(1)}.`)];
    return null;
  }
  const strong = (text: string): SentencePart => ({ text, strong: true });
  const pushed = job.pushedCount;
  const looked = job.looksCount !== null && job.looksCount > 0 ? job.looksCount : null;
  if (job.kind === "reminder" && pushed !== null && job.targetKind !== "none") {
    return pushed === 0
      ? [plain(`It has not reminded ${job.targetLabel} since yesterday.`)]
      : [plain(`It has reminded ${job.targetLabel} `), strong(times(pushed)), plain(" since yesterday.")];
  }
  if (looked !== null && pushed !== null) {
    return [
      plain("It has looked "),
      strong(times(looked)),
      plain(" since yesterday and had something to say "),
      strong(times(pushed)),
      plain("."),
    ];
  }
  if (looked !== null) {
    return [plain("It has looked "), strong(times(looked)), plain(" since yesterday.")];
  }
  if (pushed !== null) {
    const start = job.category === "subscribed" && job.sourceLabel
      ? `It is subscribed to ${job.sourceLabel} and has`
      : "It has";
    return pushed === 0
      ? [plain(`${start} had nothing to say since yesterday.`)]
      : [plain(`${start} had something to say `), strong(times(pushed)), plain(" since yesterday.")];
  }
  if (!job.lastRunAt || !job.lastRunLabel) return null;
  if (job.category === "subscribed") {
    return job.isOn ? [plain(`It has been running since ${job.lastRunLabel}.`)] : null;
  }
  return [plain(`It last ran ${job.lastRunLabel.includes(",") ? "on" : "at"} ${job.lastRunLabel}.`)];
}

function runsInsideNexus(job: JobSourceRecord): boolean {
  return job.origin === "managed" && job.scheduler === "in-process";
}

export function selectSelectedJobDetail(
  job: JobItemModel | null,
  options: Readonly<{
    offline: boolean;
    targetLabels?: ReadonlyMap<string, string>;
  }>,
): SelectedJobDetailModel | null {
  if (!job) return null;
  const canRun =
    job.managed &&
    job.canManage &&
    !(options.offline && runsInsideNexus(job.raw)) &&
    (job.kind !== "watcher" || job.enabled === true);
  const canToggle = job.managed && job.canManage && job.enabled !== null;
  const canEdit = job.managed && job.canManage;
  const canDelete = job.managed && job.canManage;
  // Taking a job over switches its old service off, so nothing is taken over that would then stand still.
  const canAdopt = !job.managed && !options.offline;

  const canEditParts = [
    "You",
    ...(job.managed && job.ownerLabel !== "You" && job.ownerLabel !== "System" ? [job.ownerLabel] : []),
    ...job.allowedActors.map((actor) =>
      actor === "privileged"
        ? "Privileged agents"
        : humanTarget(actor, options.targetLabels).label,
    ),
  ];

  return {
    job,
    steps: buildJobSteps(job),
    canRun,
    canToggle,
    canEdit,
    canDelete,
    canAdopt,
    runActionLabel: job.kind === "reminder" ? "Remind now" : "Look now",
    toggleActionLabel: job.enabled === false ? "Resume" : "Pause",
    said: jobSaid(job),
    canEditText: canEditParts.join(", "),
  };
}

export function selectJobsPageModel(input: JobsPageModelInput): JobsPageModel {
  const combinedRaw: JobSourceRecord[] = [...input.loops, ...input.candidates];
  const attached = attachIdentities(combinedRaw, input.identities);
  const knownProjectIds = [
    ...new Set(
      input.loops.flatMap((row) => (row.project ? [row.project] : [])),
    ),
  ].sort();

  const allItems = combinedRaw.map((job) =>
    normalizeJobItem(job, {
      targetLabels: input.targetLabels,
      projectLabels: input.projectLabels,
      knownProjectIds,
      identity: attached.byJob.get(job.id) ?? null,
      nowMs: input.nowMs,
    }),
  );

  // Project dropdown options over the full scope
  const projectCounts = new Map<string, { label: string; count: number }>();
  let noProjectCount = 0;
  for (const item of allItems) {
    if (!item.projectId) {
      noProjectCount += 1;
      continue;
    }
    const existing = projectCounts.get(item.projectId);
    if (existing) existing.count += 1;
    else {
      projectCounts.set(item.projectId, {
        label: humanProjectName(item.projectLabel, item.projectId),
        count: 1,
      });
    }
  }
  const projectOptions: JobsProjectOption[] = [
    { id: PROJECT_FILTER_ALL, label: "Every project", count: allItems.length },
    ...[...projectCounts.entries()]
      .sort((a, b) => a[1].label.localeCompare(b[1].label))
      .map(([id, info]) => ({ id, label: info.label, count: info.count })),
    ...(noProjectCount > 0
      ? [{ id: PROJECT_FILTER_NONE, label: "No project", count: noProjectCount }]
      : []),
  ];

  const validProjectFilter =
    input.projectFilter === PROJECT_FILTER_ALL ||
    input.projectFilter === PROJECT_FILTER_NONE ||
    projectCounts.has(input.projectFilter)
      ? input.projectFilter
      : PROJECT_FILTER_ALL;

  const selectedProjectLabel =
    projectOptions.find((option) => option.id === validProjectFilter)?.label ??
    "Every project";

  const projectItems = allItems.filter((item) => {
    if (validProjectFilter === PROJECT_FILTER_ALL) return true;
    if (validProjectFilter === PROJECT_FILTER_NONE) return !item.projectId;
    return item.projectId === validProjectFilter;
  });

  const categories: JobsCategoryCount[] = [
    { id: "all", label: "All", count: projectItems.length },
    {
      id: "conditional",
      label: "Conditional",
      count: projectItems.filter((item) => matchesCategory(item, "conditional"))
        .length,
    },
    {
      id: "scheduled",
      label: "Scheduled",
      count: projectItems.filter((item) => matchesCategory(item, "scheduled"))
        .length,
    },
    {
      id: "subscribed",
      label: "Subscribed",
      count: projectItems.filter((item) => matchesCategory(item, "subscribed"))
        .length,
    },
    {
      id: "scripts",
      label: "Scripts",
      count: projectItems.filter((item) => matchesCategory(item, "scripts")).length,
    },
  ];

  const queryTerms = input.searchQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const isSearching = queryTerms.length > 0;
  const effectiveCategory: JobsCategory = isSearching ? "all" : input.category;
  const showViewToggle = effectiveCategory !== "all" && effectiveCategory !== "scripts";
  const effectiveViewMode: JobsViewMode =
    showViewToggle ? input.viewMode : "list";

  const matchedItems = projectItems.filter((item) => {
    if (!matchesCategory(item, effectiveCategory)) return false;
    if (!isSearching) return true;
    return queryTerms.every((term) => item.searchText.includes(term));
  });

  const groupSpecs: readonly {
    id: JobsGroupId;
    title: string;
    predicate: (item: JobItemModel) => boolean;
  }[] = [
    {
      id: "attention",
      title: "Needs a look",
      predicate: (item) => item.isOn && item.needsLook,
    },
    {
      id: "subscribed",
      title: "Subscribed",
      predicate: (item) =>
        item.isOn && !item.needsLook && item.category === "subscribed",
    },
    {
      id: "scheduled",
      title: "Scheduled",
      predicate: (item) =>
        item.isOn && !item.needsLook && item.category === "scheduled",
    },
    {
      id: "scripts",
      title: "Scripts",
      predicate: (item) =>
        item.isOn && !item.needsLook && item.category === "scripts",
    },
    {
      id: "paused",
      title: "Paused",
      predicate: (item) => !item.isOn,
    },
  ];

  const listGroups: JobsListGroup[] = [];
  for (const spec of groupSpecs) {
    const items = matchedItems.filter(spec.predicate);
    if (items.length === 0) continue;
    const expanded =
      spec.id === "attention" ||
      items.length < FOLD_THRESHOLD ||
      input.expandedGroups.has(spec.id);
    const visibleItems = expanded ? items : items.slice(0, FOLD_VISIBLE);
    listGroups.push({
      id: spec.id,
      title: spec.title,
      totalCount: items.length,
      visibleItems,
      hiddenCount: items.length - visibleItems.length,
      expanded,
    });
  }

  const scheduledPool = projectItems.filter((item) =>
    matchesCategory(item, "scheduled"),
  );
  const subscribedPool = projectItems.filter((item) =>
    matchesCategory(item, "subscribed"),
  );
  const conditionalPool = projectItems.filter((item) =>
    matchesCategory(item, "conditional"),
  );

  const selectedJob =
    (input.selectedJobId
      ? matchedItems.find((item) => item.id === input.selectedJobId) ?? null
      : null) ??
    // In the wires the first row stands chosen, as it is drawn.
    (effectiveCategory === "subscribed" && effectiveViewMode === "picture"
      ? selectSubscribedWiresModel(subscribedPool, null).jobs[0]
      : undefined) ??
    listGroups[0]?.visibleItems[0] ??
    matchedItems[0] ??
    null;

  const selectedIdForPictures = selectedJob?.id ?? null;

  const scheduledClock = selectScheduledClockModel(
    scheduledPool,
    selectedIdForPictures,
    Boolean(input.narrow),
    input.nowMs,
  );
  const subscribedWires = selectSubscribedWiresModel(
    subscribedPool,
    selectedIdForPictures,
  );
  const conditionalFlow = selectConditionalFlowModel(
    conditionalPool,
    selectedIdForPictures,
    Boolean(input.compactHeight),
  );

  const activeCount = projectItems.filter((item) => item.isOn).length;
  const pausedCount = projectItems.filter((item) => !item.isOn).length;
  const needsLookCount = projectItems.filter((item) => item.needsLook).length;
  const schedulerDown = input.companionReady === false;

  const pushedKnown = projectItems.some((item) => item.pushedCount !== null);
  const totalPushed = projectItems.reduce(
    (sum, item) => sum + (item.pushedCount ?? 0),
    0,
  );
  let headerSummary: string;
  if (pushedKnown) {
    headerSummary = `${activeCount} on, ${totalPushed.toLocaleString()} message${totalPushed === 1 ? "" : "s"} since yesterday`;
  } else if (scheduledClock.nextJob && scheduledClock.nextTimeLabel) {
    // The time itself, which stays true while the page is open.
    const at = scheduledClock.nextTimeLabel;
    headerSummary = `${activeCount} on, the next ${at.includes(",") ? "on" : "at"} ${at}`;
  } else {
    headerSummary = `${activeCount} on`;
  }

  const unattachedIdentities = isSearching
    ? attached.unattached.filter((identity) =>
        queryTerms.every((term) => identity.name.toLowerCase().includes(term)),
      )
    : attached.unattached;

  const selectedDetail = selectSelectedJobDetail(selectedJob, {
    offline: schedulerDown,
    targetLabels: input.targetLabels,
  });

  return {
    headerSummary,
    activeCount,
    pausedCount,
    needsLookCount,
    offline: schedulerDown,
    effectiveCategory,
    effectiveViewMode,
    showViewToggle,
    isSearching,
    categories,
    projectOptions,
    selectedProjectLabel,
    allItems,
    matchedItems,
    listGroups,
    scheduledClock,
    subscribedWires,
    conditionalFlow,
    selectedJob,
    selectedDetail,
    unattachedIdentities,
  };
}
