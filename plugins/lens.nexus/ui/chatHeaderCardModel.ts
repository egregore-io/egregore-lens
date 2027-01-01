/**
 * Pure domain rules and projections for the chat header card.
 * Every ordering, filtering, fullness, migration, and summary rule lives here
 * so UI components stay strictly presentational. All inputs and outputs are
 * plain data without functions.
 */

import { timeOfDay } from "@/ui/design/utils/dayClock";
import type {
  AgentContextFact,
  AgentHelperFact,
  AgentSessionFact,
  AgentTicketFact,
  AgentTicketsFact,
  ChatFileAction,
  ChatFileFact,
  ChatInboxFact,
  ChatShellFact,
  SessionRunningAccountFact,
} from "./agentSessionFacts";
import type { NexusRuntime } from "./model";
import { countedCapacity, parseRuntimeModelReport } from "./runtimeTelemetry";
import { buildTelemetrySummary } from "./telemetryBrief";

export type ChatHeaderCardSectionId =
  | "context"
  | "account"
  | "outputs"
  | "tickets"
  | "subagents"
  | "inbox"
  | "shell";

export type ChatHeaderCardPreferences = Readonly<{
  expanded: boolean;
  pinned: boolean;
  order: readonly ChatHeaderCardSectionId[] | undefined;
}>;

export const CONTEXT_WARNING_THRESHOLD = 80;
export const INLINE_TICKET_LIMIT = 3;

export const CARD_SECTION_ORDER: readonly ChatHeaderCardSectionId[] = [
  "context",
  "account",
  "outputs",
  "tickets",
  "subagents",
  "inbox",
  "shell",
];

export const CLASSIC_SECTION_ORDER: readonly ChatHeaderCardSectionId[] = [
  "outputs",
  "tickets",
  "subagents",
  "inbox",
  "context",
  "shell",
];

const ALL_SECTION_IDS: ReadonlySet<string> = new Set(CARD_SECTION_ORDER);

export const DEFAULT_PREFERENCES: ChatHeaderCardPreferences = {
  expanded: false,
  pinned: false,
  order: undefined,
};

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(Math.round(tokens));
}

export function isCardSectionId(value: unknown): value is ChatHeaderCardSectionId {
  return typeof value === "string" && ALL_SECTION_IDS.has(value);
}

/**
 * Sections available for this chat.
 * Shell is omitted where local shells are unavailable; Tickets is omitted
 * whenever Project Management is disabled so the word never leaks.
 */
export function resolveOfferedSections(options: {
  localShells: boolean;
  projectManagement: boolean;
  defaultOrder?: readonly ChatHeaderCardSectionId[];
}): readonly ChatHeaderCardSectionId[] {
  const base = options.defaultOrder ?? CARD_SECTION_ORDER;
  return base.filter((id) => {
    if (id === "shell" && !options.localShells) return false;
    if (id === "tickets" && !options.projectManagement) return false;
    return true;
  });
}

export function resolveVisibleSections(
  order: readonly ChatHeaderCardSectionId[] | undefined,
  offered: readonly ChatHeaderCardSectionId[],
): Readonly<{
  visible: readonly ChatHeaderCardSectionId[];
  hidden: readonly ChatHeaderCardSectionId[];
}> {
  const offeredSet = new Set(offered);
  const visible = order
    ? order.filter((id, index) => offeredSet.has(id) && order.indexOf(id) === index)
    : [...offered];
  const visibleSet = new Set(visible);
  const hidden = offered.filter((id) => !visibleSet.has(id));
  return { visible, hidden };
}

/**
 * Full ordered list for the customization view: visible items in saved order
 * followed by hidden items in their default offered order.
 */
export function resolveEditorSections(
  order: readonly ChatHeaderCardSectionId[] | undefined,
  offered: readonly ChatHeaderCardSectionId[],
): readonly Readonly<{ id: ChatHeaderCardSectionId; visible: boolean }>[] {
  const { visible, hidden } = resolveVisibleSections(order, offered);
  return [
    ...visible.map((id) => ({ id, visible: true })),
    ...hidden.map((id) => ({ id, visible: false })),
  ];
}

export function moveSection(
  order: readonly ChatHeaderCardSectionId[] | undefined,
  offered: readonly ChatHeaderCardSectionId[],
  fromIndex: number,
  toIndex: number,
): readonly ChatHeaderCardSectionId[] {
  const { visible } = resolveVisibleSections(order, offered);
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visible.length ||
    toIndex >= visible.length ||
    fromIndex === toIndex
  ) {
    return visible;
  }
  const next = [...visible];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

export function moveEditorSectionUp(
  order: readonly ChatHeaderCardSectionId[] | undefined,
  offered: readonly ChatHeaderCardSectionId[],
  index: number,
): readonly ChatHeaderCardSectionId[] {
  const rows = resolveEditorSections(order, offered);
  if (index <= 0 || index >= rows.length) {
    return resolveVisibleSections(order, offered).visible;
  }
  const next = [...rows];
  const prev = next[index - 1]!;
  next[index - 1] = next[index]!;
  next[index] = prev;
  return next.filter((row) => row.visible).map((row) => row.id);
}

export function toggleSectionVisibility(
  order: readonly ChatHeaderCardSectionId[] | undefined,
  offered: readonly ChatHeaderCardSectionId[],
  id: ChatHeaderCardSectionId,
  enabled: boolean,
): readonly ChatHeaderCardSectionId[] {
  const { visible } = resolveVisibleSections(order, offered);
  if (enabled) {
    if (visible.includes(id) || !offered.includes(id)) return visible;
    return [...visible, id];
  }
  return visible.filter((item) => item !== id);
}

export function parseStoredPreferences(raw: string): ChatHeaderCardPreferences {
  if (!raw) return DEFAULT_PREFERENCES;
  try {
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return DEFAULT_PREFERENCES;
    const rawOrder = Array.isArray(data.order) ? [...data.order] : undefined;
    // Add tickets once to older saved layouts, preserving user order.
    if (rawOrder && !data.ticketsKnown && !rawOrder.includes("tickets")) {
      const outputsIndex = rawOrder.indexOf("outputs");
      rawOrder.splice(outputsIndex + 1, 0, "tickets");
    }
    // Add account once to older saved layouts right below context, preserving user order.
    if (rawOrder && !data.accountKnown && !rawOrder.includes("account")) {
      const contextIndex = rawOrder.indexOf("context");
      rawOrder.splice(contextIndex >= 0 ? contextIndex + 1 : 0, 0, "account");
    }
    const order = rawOrder
      ? [...new Set(rawOrder.filter(isCardSectionId))]
      : undefined;
    return {
      expanded: data.expanded === true,
      pinned: data.pinned === true,
      order,
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

export function serializeStoredPreferences(prefs: ChatHeaderCardPreferences): string {
  return JSON.stringify({
    expanded: prefs.expanded,
    pinned: prefs.pinned,
    order: prefs.order,
    ticketsKnown: true,
    accountKnown: true,
  });
}

export function preferencesEqual(
  left: ChatHeaderCardPreferences,
  right: ChatHeaderCardPreferences,
): boolean {
  if (left.expanded !== right.expanded || left.pinned !== right.pinned) return false;
  if (left.order === right.order) return true;
  if (!left.order || !right.order) return false;
  if (left.order.length !== right.order.length) return false;
  return left.order.every((id, index) => id === right.order![index]);
}

/**
 * Derive context fullness (% full) from real runtime telemetry.
 * Never fabricates a percentage when offline or when no observation is reported.
 */
export function deriveContextFullness(
  runtime: NexusRuntime | null,
  offline: boolean,
): AgentContextFact {
  if (offline) return { kind: "offline" };
  try {
    const telemetry = parseRuntimeModelReport(runtime?.modelReport).telemetry;
    const context = telemetry?.context;
    if (!context || context.status !== "observed" || !context.observation) {
      return { kind: "unreported" };
    }
    const obs = context.observation;
    const capacity = obs.effectiveCapacityTokens?.value;
    let usedPercent: number | null = null;
    if (obs.usedPercent && Number.isFinite(obs.usedPercent.value)) {
      usedPercent = clampPercent(obs.usedPercent.value);
    } else if (obs.remainingPercent && Number.isFinite(obs.remainingPercent.value)) {
      usedPercent = clampPercent(100 - obs.remainingPercent.value);
    } else if (capacity != null && capacity > 0 && obs.usedTokens) {
      usedPercent = clampPercent((obs.usedTokens.value / capacity) * 100);
    } else if (capacity != null && capacity > 0 && obs.remainingTokens) {
      usedPercent = clampPercent(((capacity - obs.remainingTokens.value) / capacity) * 100);
    }
    if (usedPercent === null) return { kind: "unreported" };

    const summaryRow = buildTelemetrySummary(telemetry).rows.find((row) => row.id === "context");
    const remainingLabel =
      summaryRow?.status === "observed" ? (summaryRow.summary?.split(" · ")[0] ?? null) : null;

    const used =
      obs.usedTokens?.value ??
      (obs.remainingTokens != null && capacity ? Math.max(0, capacity - obs.remainingTokens.value) : null);
    const reportedPercent = obs.usedPercent?.value ??
      (obs.remainingPercent ? 100 - obs.remainingPercent.value : undefined);
    const limit = used == null ? null : countedCapacity(used, reportedPercent, capacity);
    const tokensLabel = used == null ? null
      : limit ? `${formatCompactTokens(used)} of ${formatCompactTokens(limit)} tokens`
        : `${formatCompactTokens(used)} tokens`;

    return {
      kind: "observed",
      usedPercent,
      warning: usedPercent >= CONTEXT_WARNING_THRESHOLD,
      remainingLabel,
      tokensLabel,
    };
  } catch {
    return { kind: "unreported" };
  }
}

export type CardFileFilter = "all" | ChatFileAction;

export function filterCardFiles(
  files: readonly ChatFileFact[],
  query: string,
  filter: CardFileFilter,
): readonly ChatFileFact[] {
  const normalizedQuery = query.trim().toLowerCase();
  return files.filter((file) => {
    if (filter !== "all" && file.action !== filter) return false;
    if (!normalizedQuery) return true;
    return (
      file.name.toLowerCase().includes(normalizedQuery) ||
      file.path.toLowerCase().includes(normalizedQuery)
    );
  });
}

export function filterCardTickets(
  tickets: readonly AgentTicketFact[],
  query: string,
): readonly AgentTicketFact[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return tickets;
  return tickets.filter((ticket) =>
    [ticket.ref, ticket.title, ticket.stage ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(normalizedQuery),
  );
}

export type CardTicketGroup = Readonly<{
  label: string;
  items: readonly AgentTicketFact[];
}>;

export function groupCardTickets(
  tickets: readonly AgentTicketFact[],
): readonly CardTicketGroup[] {
  const groups = new Map<string, AgentTicketFact[]>();
  for (const ticket of tickets) {
    const label = ticket.stage?.trim() || (ticket.active ? "In progress" : "Open");
    const bucket = groups.get(label);
    if (bucket) bucket.push(ticket);
    else groups.set(label, [ticket]);
  }
  return [...groups.entries()].map(([label, items]) => ({ label, items }));
}

export type ChatHeaderCardSummary = Readonly<{
  offeredSections: readonly ChatHeaderCardSectionId[];
  visibleSections: readonly ChatHeaderCardSectionId[];
  hiddenSections: readonly ChatHeaderCardSectionId[];
  accountSummaryText: string;
  accountNextStartText: string | null;
  changedFiles: readonly ChatFileFact[];
  changedFilesCount: number;
  filesSummaryText: string;
  inlineTickets: readonly AgentTicketFact[];
  totalTicketsCount: number;
  ticketsSummaryText: string;
  helpersCount: number;
  helpersSummaryText: string;
  inboxCount: number;
  inboxUnreadCount: number;
  inboxSummaryText: string;
  shellLabel: string;
  shellSummaryText: string;
}>;

export type ChatHeaderCardInputs = Readonly<{
  agent: AgentSessionFact;
  account?: SessionRunningAccountFact;
  files: readonly ChatFileFact[];
  tickets: AgentTicketsFact;
  helpers: readonly AgentHelperFact[];
  inbox: ChatInboxFact;
  shell: ChatShellFact;
}>;

const UNKNOWN_ACCOUNT: SessionRunningAccountFact = {
  kind: "unknown",
  runningName: null,
  percentLeft: null,
  nextStartName: null,
};

/** The account a session runs on, in the same words wherever it stands. */
export function formatRunningAccount(
  account: SessionRunningAccountFact = UNKNOWN_ACCOUNT,
): Readonly<{ text: string; nextStart: string | null }> {
  const name =
    account.kind === "named" && account.runningName
      ? account.runningName
      : account.kind === "host_own"
        ? "This computer's login"
        : "Not known yet";
  const left =
    typeof account.percentLeft === "number" && Number.isFinite(account.percentLeft)
      ? ` · ${Math.round(account.percentLeft)}% left`
      : "";
  return {
    text: `${name}${left}`,
    nextStart: account.nextStartName ? `next start: ${account.nextStartName}` : null,
  };
}

export function selectCardSummary(
  facts: ChatHeaderCardInputs,
  preferences: ChatHeaderCardPreferences,
  defaultOrder: readonly ChatHeaderCardSectionId[] = CARD_SECTION_ORDER,
): ChatHeaderCardSummary {
  const offeredSections = resolveOfferedSections({
    localShells: facts.shell.offered,
    projectManagement: facts.tickets.available,
    defaultOrder,
  });
  const { visible: visibleSections, hidden: hiddenSections } = resolveVisibleSections(
    preferences.order,
    offeredSections,
  );

  const { text: accountSummaryText, nextStart: accountNextStartText } = formatRunningAccount(facts.account);

  const changedFiles = facts.files.filter(
    (file) => file.action === "created" || file.action === "edited",
  );
  const changedFilesCount = changedFiles.length;
  const filesSummaryText = facts.agent.remote
    ? "View in brief"
    : changedFiles[0]?.name ?? "Nothing in this turn";

  const allTickets = facts.tickets.available ? facts.tickets.items : [];
  const totalTicketsCount = allTickets.length;
  const inlineTickets = allTickets.slice(0, INLINE_TICKET_LIMIT);
  const ticketsSummaryText = !facts.tickets.available
    ? ""
    : facts.tickets.status === "unavailable"
      ? "Unavailable"
      : facts.tickets.status === "loading"
        ? "Loading…"
        : totalTicketsCount > 0
          ? "All"
          : "None open";

  const helpersCount = facts.helpers.length;
  const helpersSummaryText = facts.agent.offline
    ? "Offline"
    : facts.helpers[0]?.name ?? "Nobody at work";

  const inboxCount = facts.inbox.count;
  const inboxUnreadCount = facts.inbox.unreadCount;
  const inboxSummaryText = !facts.inbox.known && facts.inbox.count === 0
    ? ""
    : facts.inbox.preview ?? (facts.inbox.count > 0 ? `${facts.inbox.count} messages` : "Nothing new");

  const shellLabel = facts.shell.open ? "Focus Shell" : "Open Shell";
  const shellSummaryText = facts.shell.waiting ? "Waiting…" : facts.shell.open ? "Open" : "";

  return {
    offeredSections,
    visibleSections,
    hiddenSections,
    accountSummaryText,
    accountNextStartText,
    changedFiles,
    changedFilesCount,
    filesSummaryText,
    inlineTickets,
    totalTicketsCount,
    ticketsSummaryText,
    helpersCount,
    helpersSummaryText,
    inboxCount,
    inboxUnreadCount,
    inboxSummaryText,
    shellLabel,
    shellSummaryText,
  };
}

export const CARD_SECTION_LABELS: Readonly<Record<ChatHeaderCardSectionId, string>> = {
  context: "How full",
  account: "Account",
  outputs: "Files",
  tickets: "Tickets",
  subagents: "Helpers",
  inbox: "Inbox",
  shell: "Shell",
};

export function formatHelperElapsed(startedAt: number, nowMs: number = Date.now()): string {
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  if (elapsedSeconds < 60) return `${elapsedSeconds}s`;
  const minutes = Math.floor(elapsedSeconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function formatAgentStatusLine(
  status: AgentSessionFact["status"],
): string {
  if (
    status.tone === "working" &&
    typeof status.workingSince === "number" &&
    Number.isFinite(status.workingSince)
  ) {
    const date = new Date(status.workingSince);
    return `${status.label}, since ${timeOfDay(date)}`;
  }
  return status.label;
}
