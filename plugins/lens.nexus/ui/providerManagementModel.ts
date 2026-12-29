/**
 * Pure projection model for Settings > Provider Management.
 *
 * Zero React, zero side effects, zero store reads. Projects `AgentAccountStore`,
 * `NexusStore`, `ManagerPreferences`, and `ProxyActivityStore` snapshots into
 * the Cards and List views, account detail sheet, traffic sheet, and rail
 * warnings configuration.
 */

import { humanAgentName } from "@/lib/humanLabels";
import { sameHarness } from "./accountSignIn";
import { selectSessionRunningAccount } from "./agentAccountStore";
import { HARNESS_DESCRIPTORS } from "./harnesses";
import {
  agentMembers,
  harnessKind,
  type NexusMember,
  type NexusRuntime,
} from "./model";
import {
  alertToneForAccount,
  lowestWindowPercentLeft,
  sameLogin,
  stripAccountRefs,
  type AccountView,
  type AllowanceWindowView,
  type NexusManagerPreferences,
} from "./nexusManagerApi";
import type { ProxyActivityStoreSnapshot } from "./proxyActivityStore";

export type ProviderKey = string;

export type ProviderAccountStateKind =
  | "active"
  | "signin"
  | "paused"
  | "drifted"
  | "same_login"
  | "unavailable";

export type ProviderWindowRow = Readonly<{
  label: string;
  weekly: boolean;
  percentLeft: number | null;
  resetsAt: string | null;
  resetHours: number | null;
  resetMinutes: number | null;
  resetPhrase: string | null;
  tone: "ok" | "low" | "bad";
}>;

export type ProviderAttachedAgentRow = Readonly<{
  agentId: string;
  name: string;
  member: NexusMember | null;
  subtitle: string;
  pendingRunningAccount: string | null;
  canRestart: boolean;
}>;

export type ProviderAccountRowModel = Readonly<{
  id: string;
  providerKey: ProviderKey;
  providerLabel: string;
  label: string;
  handle: string | null;
  hostDefault: boolean;
  stateKind: ProviderAccountStateKind;
  tone: "ok" | "low" | "bad";
  statusWord: string;
  subtitle: string;
  flagText: string | null;
  weeklyPercentLeft: number | null;
  shortPercentLeft: number | null;
  lowestPercentLeft: number | null;
  weeklyResetHours: number | null;
  shortResetMinutes: number | null;
  windows: readonly ProviderWindowRow[];
  staleUsage: boolean;
  observedAt: string | null;
  proxyUrl: string | null;
  pinnedInRail: boolean;
  agents: readonly ProviderAttachedAgentRow[];
  raw: AccountView;
}>;

export type ProviderGroupModel = Readonly<{
  providerKey: ProviderKey;
  providerLabel: string;
  accounts: readonly ProviderAccountRowModel[];
  hasMeasuredAllowance: boolean;
}>;

export type ProviderHeroModel =
  | Readonly<{
      kind: "tight";
      account: ProviderAccountRowModel;
      nextAccount: ProviderAccountRowModel | null;
      headline: string;
      body: string;
      reliefTargets: readonly ProviderAccountRowModel[];
    }>
  | Readonly<{
      kind: "calm";
      account: ProviderAccountRowModel;
      headline: string;
      body: string;
    }>
  | Readonly<{
      kind: "empty";
      headline: string;
      body: string;
    }>;

export type FilledNextRowModel = Readonly<{
  account: ProviderAccountRowModel;
  windowLabel: string;
  minutesUntilReset: number;
}>;

export type ProviderTrafficRouteRow = Readonly<{
  key: string;
  agentId: string | null;
  agentName: string;
  member: NexusMember | null;
  accountLabel: string;
  statusText: string;
  active: boolean;
  requestCount: number;
  errorCount: number;
}>;

export type ProviderTrafficModel = Readonly<{
  available: boolean;
  requestsTotal: number;
  errorsTotal: number;
  bars: readonly number[];
  routes: readonly ProviderTrafficRouteRow[];
  rules: readonly Readonly<{ id: string; title: string; summary: string | null }>[];
}>;

export type ProviderManagementViewModel = Readonly<{
  totalCount: number;
  canRemove: boolean;
  accounts: readonly ProviderAccountRowModel[];
  filteredAccounts: readonly ProviderAccountRowModel[];
  needsYou: readonly ProviderAccountRowModel[];
  groups: readonly ProviderGroupModel[];
  hero: ProviderHeroModel;
  filledNext: readonly FilledNextRowModel[];
  railPinnedIds: readonly string[];
  warnThreshold: number;
  alertThreshold: number;
  traffic: ProviderTrafficModel;
}>;

const PROVIDER_ORDER = ["claude", "codex", "antigravity", "opencode"];

export function canonicalProviderKey(rawHarness: string): ProviderKey {
  const lower = rawHarness.trim().toLowerCase();
  if (lower === "agy" || lower === "antigravity") return "antigravity";
  if (lower === "claude" || lower === "claude-code" || lower === "claude_code") {
    return "claude";
  }
  if (lower === "codex" || lower === "openai") return "codex";
  if (lower === "opencode") return "opencode";
  return lower || "other";
}

export function providerDisplayLabel(providerKey: ProviderKey): string {
  if (providerKey === "claude") return "Claude Code";
  if (providerKey === "codex") return "Codex";
  if (providerKey === "antigravity") return "Antigravity";
  if (providerKey === "opencode") return "OpenCode";
  const match = HARNESS_DESCRIPTORS.find(
    (d) =>
      d.id.toLowerCase() === providerKey ||
      (providerKey === "antigravity" && d.id === "agy"),
  );
  return match?.name ?? providerKey;
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function formatResetTimestamp(
  iso: string | null | undefined,
  now: number,
): { hours: number | null; minutes: number | null; phrase: string | null } {
  if (!iso) return { hours: null, minutes: null, phrase: null };
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return { hours: null, minutes: null, phrase: null };
  const diffMs = Math.max(0, target - now);
  const minutes = Math.round(diffMs / 60_000);
  const hours = diffMs / 3_600_000;
  if (minutes < 1) {
    return { hours: 0, minutes: 0, phrase: "full again soon" };
  }
  if (hours < 20) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    const span = h > 0 ? `${h} h ${m} min` : `${m} min`;
    return { hours, minutes, phrase: `full again in ${span}` };
  }
  const date = new Date(target);
  const today = new Date(now);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const day =
    date.toDateString() === today.toDateString()
      ? "today"
      : WEEKDAYS[date.getDay()]!;
  return { hours, minutes, phrase: `full again ${day} ${hh}:${mm}` };
}

function windowTone(
  percentLeft: number | null,
  warnThreshold: number,
  alertThreshold: number,
): "ok" | "low" | "bad" {
  if (percentLeft === null) return "ok";
  if (percentLeft <= alertThreshold) return "bad";
  if (percentLeft <= warnThreshold) return "low";
  return "ok";
}

function formatAgentNamesList(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

function projectAccountRow(
  account: AccountView,
  allAccounts: readonly AccountView[],
  membersByAgentId: ReadonlyMap<string, NexusMember>,
  runtimesByAgentId: ReadonlyMap<string, NexusRuntime>,
  pinnedSet: ReadonlySet<string>,
  prefs: NexusManagerPreferences,
  now: number,
): ProviderAccountRowModel {
  const providerKey = canonicalProviderKey(account.harness);
  const providerLabel = providerDisplayLabel(providerKey);
  const sameLoginFlag = sameLogin(account);
  const driftFlag = account.configDrifted
    ? "Its settings were changed outside Lens"
    : null;
  const flagText = sameLoginFlag ?? driftFlag;

  const stateKind: ProviderAccountStateKind =
    account.status === "pending_signin" || account.status === "missing_local"
      ? "signin"
      : account.status === "disabled"
        ? "paused"
        : account.status === "provider_disabled" || account.status === "archived"
          ? "unavailable"
          : account.configDrifted
            ? "drifted"
            : sameLoginFlag
              ? "same_login"
              : "active";

  const windows: ProviderWindowRow[] = account.usage.windows.map(
    (w: AllowanceWindowView) => {
      const pct =
        typeof w.percentLeft === "number" && Number.isFinite(w.percentLeft)
          ? Math.max(0, Math.min(100, Math.round(w.percentLeft)))
          : null;
      const reset = formatResetTimestamp(w.resetsAt, now);
      return {
        label: w.label,
        weekly: w.weekly,
        percentLeft: pct,
        resetsAt: w.resetsAt ?? null,
        resetHours: reset.hours,
        resetMinutes: reset.minutes,
        resetPhrase: reset.phrase,
        tone: windowTone(pct, prefs.warnThreshold, prefs.alertThreshold),
      };
    },
  );

  const weeklyWindow = windows.find((w) => w.weekly) ?? null;
  const shortWindow = windows.find((w) => !w.weekly) ?? null;
  const lowestRaw = lowestWindowPercentLeft(account);
  const lowestPercentLeft =
    lowestRaw !== null ? Math.max(0, Math.min(100, Math.round(lowestRaw))) : null;

  const alertTone = alertToneForAccount(account, prefs);
  const tone: "ok" | "low" | "bad" =
    stateKind === "paused" || stateKind === "unavailable"
      ? "ok"
      : stateKind === "signin"
        ? "bad"
        : alertTone === "alert"
          ? "bad"
          : alertTone === "warn"
            ? "low"
            : "ok";

  const statusWord =
    stateKind === "signin"
      ? "Sign in again"
      : stateKind === "paused"
        ? "Paused"
        : stateKind === "unavailable"
          ? "Unavailable"
          : lowestPercentLeft !== null
            ? `${lowestPercentLeft}% left`
            : "No limit reported";

  const subtitle =
    flagText ??
    (stateKind === "paused"
      ? "Paused"
      : stateKind === "signin"
        ? "Sign in again"
        : shortWindow && shortWindow.percentLeft !== null
          ? `${shortWindow.label}: ${shortWindow.percentLeft}%${shortWindow.resetPhrase ? `, ${shortWindow.resetPhrase}` : ""}`
          : weeklyWindow && weeklyWindow.percentLeft !== null
            ? `${weeklyWindow.label}: ${weeklyWindow.percentLeft}%${weeklyWindow.resetPhrase ? `, ${weeklyWindow.resetPhrase}` : ""}`
            : account.expectedHandle?.trim() || "No limit reported");

  const accountsSnapshot = {
    status: "ready" as const,
    providerAvailable: true,
    accounts: allAccounts,
    canRemove: false,
    observedAt: null,
    revision: 0,
  };

  const agents: ProviderAttachedAgentRow[] = account.attachedIdentities.map(
    (identity) => {
      const member = membersByAgentId.get(identity.agentId) ?? null;
      const runtime = runtimesByAgentId.get(identity.agentId) ?? null;
      const runningFact = selectSessionRunningAccount({
        runtime,
        accountsSnapshot,
        agentId: identity.agentId,
        harness: member ? harnessKind(member.agent) : account.harness,
        remote: Boolean(member?.remote),
        node: member?.node ?? null,
        offline: false,
        stale: false,
      });
      const pendingRunningAccount =
        runningFact.nextStartName !== null && runningFact.runningName
          ? runningFact.runningName
          : null;
      const name = humanAgentName(member?.name ?? identity.name, identity.agentId);
      const workLine =
        pendingRunningAccount
          ? `Still on ${pendingRunningAccount} until it starts again`
          : member?.currentWork?.trim() ||
            (member?.presence === "busy" ? "Working" : "Quiet");
      return {
        agentId: identity.agentId,
        name,
        member,
        subtitle: workLine,
        pendingRunningAccount,
        canRestart: Boolean(pendingRunningAccount && member),
      };
    },
  );

  return {
    id: account.id,
    providerKey,
    providerLabel,
    label: account.label,
    handle: account.expectedHandle?.trim() || null,
    hostDefault: account.profileMode === "host_default",
    stateKind,
    tone,
    statusWord,
    subtitle,
    flagText,
    weeklyPercentLeft: weeklyWindow?.percentLeft ?? lowestPercentLeft,
    shortPercentLeft: shortWindow?.percentLeft ?? null,
    lowestPercentLeft,
    weeklyResetHours: weeklyWindow?.resetHours ?? null,
    shortResetMinutes: shortWindow?.resetMinutes ?? null,
    windows,
    staleUsage: account.usage.stale,
    observedAt: account.usage.observedAt ?? null,
    proxyUrl: account.proxyUrl?.trim() || null,
    pinnedInRail: pinnedSet.has(account.id),
    agents,
    raw: account,
  };
}

function rankAccount(row: ProviderAccountRowModel): number {
  const toneWeight = row.tone === "bad" ? 25 : row.tone === "low" ? 12 : 0;
  return -(row.agents.length * 10) - toneWeight;
}

export type BuildProviderManagementModelInput = Readonly<{
  accounts: readonly AccountView[];
  canRemove: boolean;
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  prefs: NexusManagerPreferences;
  proxyActivity: ProxyActivityStoreSnapshot;
  search: string;
  now?: number;
}>;

export function buildProviderManagementViewModel(
  input: BuildProviderManagementModelInput,
): ProviderManagementViewModel {
  const now = input.now ?? Date.now();
  const visibleAccounts = input.accounts.filter((a) => a.status !== "archived");
  const allAgents = agentMembers(input.members, input.runtimes);
  const membersByAgentId = new Map<string, NexusMember>();
  for (const m of allAgents) {
    if (m.agentId) membersByAgentId.set(m.agentId, m);
  }
  const runtimesByAgentId = new Map<string, NexusRuntime>();
  for (const rt of input.runtimes) {
    if (rt.agentId) runtimesByAgentId.set(rt.agentId, rt);
  }

  const railPinnedIds = stripAccountRefs(visibleAccounts as AccountView[], input.prefs);
  const pinnedSet = new Set(railPinnedIds);

  const accounts = visibleAccounts.map((acc) =>
    projectAccountRow(
      acc,
      visibleAccounts,
      membersByAgentId,
      runtimesByAgentId,
      pinnedSet,
      input.prefs,
      now,
    ),
  );

  const q = input.search.trim().toLowerCase();
  const filteredAccounts = q
    ? accounts.filter((row) => {
        const hay = [
          row.label,
          row.providerLabel,
          row.handle ?? "",
          ...row.agents.map((a) => a.name),
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
    : accounts;

  const needsYou = accounts.filter(
    (row) =>
      row.stateKind === "signin" ||
      row.stateKind === "drifted" ||
      (row.stateKind === "active" && row.tone === "bad"),
  );

  // Group filtered accounts by canonical provider order
  const bucketMap = new Map<ProviderKey, ProviderAccountRowModel[]>();
  for (const row of filteredAccounts) {
    const list = bucketMap.get(row.providerKey) ?? [];
    list.push(row);
    bucketMap.set(row.providerKey, list);
  }
  const sortedProviderKeys = [...bucketMap.keys()].sort((a, b) => {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
  const groups: ProviderGroupModel[] = sortedProviderKeys.map((key) => {
    const list = [...(bucketMap.get(key) ?? [])].sort(
      (a, b) => rankAccount(a) - rankAccount(b),
    );
    return {
      providerKey: key,
      providerLabel: providerDisplayLabel(key),
      accounts: list,
      hasMeasuredAllowance: list.some((a) => a.lowestPercentLeft !== null),
    };
  });

  // Hero: lowest remaining active account (excluding paused & duplicate sameLogin)
  const measuredActive = accounts
    .filter(
      (a) =>
        a.stateKind === "active" &&
        a.lowestPercentLeft !== null,
    )
    .sort((a, b) => (a.lowestPercentLeft ?? 100) - (b.lowestPercentLeft ?? 100));

  const tightAccounts = measuredActive.filter(
    (a) => (a.lowestPercentLeft ?? 100) <= input.prefs.warnThreshold,
  );

  let hero: ProviderHeroModel;
  if (tightAccounts.length > 0) {
    const primary = tightAccounts[0]!;
    const secondary = tightAccounts[1] ?? null;
    const reliefTargets = accounts
      .filter(
        (other) =>
          other.id !== primary.id &&
          sameHarness(other.raw.harness, primary.raw.harness) &&
          other.stateKind === "active" &&
          (!primary.handle || other.handle !== primary.handle),
      )
      .sort(
        (a, b) => (b.lowestPercentLeft ?? 0) - (a.lowestPercentLeft ?? 0),
      );
    const agentNames = formatAgentNamesList(primary.agents.map((a) => a.name));
    const resetWindow =
      primary.windows.find((w) => w.percentLeft === primary.lowestPercentLeft) ??
      primary.windows[0];
    hero = {
      kind: "tight",
      account: primary,
      nextAccount: secondary,
      headline: `${primary.providerLabel} is at ${primary.lowestPercentLeft}%`,
      body: [
        resetWindow?.resetPhrase
          ? `${resetWindow.resetPhrase[0]!.toUpperCase()}${resetWindow.resetPhrase.slice(1)}.`
          : null,
        agentNames
          ? `${agentNames} ${primary.agents.length === 1 ? "works" : "work"} on it.`
          : null,
      ]
        .filter(Boolean)
        .join(" "),
      reliefTargets,
    };
  } else if (measuredActive.length > 0) {
    const closest = measuredActive[0]!;
    const resetWindow =
      closest.windows.find((w) => w.percentLeft === closest.lowestPercentLeft) ??
      closest.windows[0];
    hero = {
      kind: "calm",
      account: closest,
      headline: "Everything has plenty left",
      body: `Closest is ${closest.providerLabel}, ${closest.label}: ${closest.lowestPercentLeft}% left${resetWindow?.resetPhrase ? `, ${resetWindow.resetPhrase}` : ""}.`,
    };
  } else {
    hero = {
      kind: "empty",
      headline: "No account says how much is left",
      body: "Add one, or check again.",
    };
  }

  // Filled again next (soonest resets among active accounts with usage < 100%)
  const filledNext: FilledNextRowModel[] = accounts
    .filter((a) => a.stateKind === "active")
    .flatMap((account) =>
      account.windows
        .filter(
          (w) =>
            w.percentLeft !== null &&
            w.percentLeft < 99 &&
            w.resetMinutes !== null &&
            w.resetMinutes > 0,
        )
        .map((w) => ({
          account,
          windowLabel: `${w.label.toLowerCase()}, ${w.resetPhrase?.replace(/^full again\s+/i, "") ?? ""}`.trim(),
          minutesUntilReset: w.resetMinutes!,
        })),
    )
    .sort((a, b) => a.minutesUntilReset - b.minutesUntilReset)
    .slice(0, 3);

  // Traffic projection from real admin_proxy_activity
  const act = input.proxyActivity.activity;
  const pol = input.proxyActivity.policy;
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const maxPoint = Math.max(
    1,
    ...(act?.points.map((p) => p.count) ?? [0]),
  );
  const bars = (act?.points ?? []).map((p) =>
    p.count === 0 ? 3 : Math.max(8, Math.round((p.count / maxPoint) * 100)),
  );
  const routes: ProviderTrafficRouteRow[] = (act?.routes ?? []).map(
    (route, index) => {
      const member = route.agentId
        ? (membersByAgentId.get(route.agentId) ?? null)
        : null;
      const acct = route.accountRef
        ? (accountById.get(route.accountRef) ?? null)
        : null;
      return {
        key: `${route.sessionId ?? route.agentId ?? "route"}-${index}`,
        agentId: route.agentId,
        agentName: member?.name ?? route.agentName ?? "Session",
        member,
        accountLabel: acct
          ? `${acct.providerLabel}, ${acct.label}`
          : route.harness
            ? providerDisplayLabel(canonicalProviderKey(route.harness))
            : "Unbound",
        statusText: route.active ? "Active" : "Ended",
        active: route.active,
        requestCount: route.requestCount,
        errorCount: route.errorCount,
      };
    },
  );

  const traffic: ProviderTrafficModel = {
    available: Boolean(act?.available),
    requestsTotal: act?.requestsTotal ?? 0,
    errorsTotal: act?.errorsTotal ?? 0,
    bars,
    routes,
    rules: (pol?.rules ?? []).map((rule) => ({
      id: rule.id,
      title: rule.title,
      summary: rule.summary,
    })),
  };

  return {
    totalCount: accounts.length,
    canRemove: input.canRemove,
    accounts,
    filteredAccounts,
    needsYou,
    groups,
    hero,
    filledNext,
    railPinnedIds,
    warnThreshold: input.prefs.warnThreshold,
    alertThreshold: input.prefs.alertThreshold,
    traffic,
  };
}
