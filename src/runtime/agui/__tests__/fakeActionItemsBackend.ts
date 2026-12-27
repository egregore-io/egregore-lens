import { fileReview } from "../../implementations/fileReview";
// Test-only fake of the Lens backend behind `window.lensElectron`, for the
// action-item, track, decision and comment thread commands (comments:
// fakeCommentsStore.ts). It mirrors lens/domains/projects/action_items.py,
// action_tracks.py and action_decisions.py: a
// write commits, then emit_change sends `action_items_changed` as an AG-UI
// CUSTOM frame on the global `agui` channel, then the command returns. Like
// the backend, an update stamps its own `updatedAt` (and `completedAt` when
// the status becomes done), so an echo of a client save never equals what the
// client sent byte for byte. Reads can be held to stage stale or late results.
// Decisions (C43) follow the backend's rules and refusal texts exactly:
// insert-only create with host-assigned id, alias, keys and asker, unknown
// fields refused, revision-checked transitions (a stale revision is a
// `conflict` with the current row, no write, no frame), bounded cursor pages
// with true totals and the page byte budget, and append-only history.
import type { LensActionItemsRuntime, LensCommentsRuntime } from "../../LensRuntimeContract";
import * as domain from "../../implementations/tauriDomains";
import type {
  ActionDecision,
  ActionDecisionEvent,
  ActionDecisionOption,
  ActionDecisionState,
  ActionItemLatestUpdate,
  ActionItemUpdate,
  ActionItemUpdateKind,
  ActionItemUpdateSource,
  ActionTrack,
  PersistedActionItem,
  ProjectMeta,
} from "../../implementations/tauriDomains";
import { commentsOverNexus, createFakeCommentsStore } from "./fakeCommentsStore";
import { builtInColumns } from "@/stores/actionColumns/actionColumns";
import { isPersonAssignee } from "@/stores/actionables/actionables";
import { needsOversight } from "../../types/boardStatus";

/** As lens/domains/projects/action_decisions.py (C43). */
const DECISION_BOUNDS = {
  title: 200,
  context: 8000,
  area: 60,
  options: 8,
  optionLabel: 300,
  optionDescription: 2000,
  recommendation: 2000,
  answerText: 4000,
  note: 4000,
  revisionMax: 2 ** 53 - 1,
  pageLimitDefault: 50,
  pageLimitMax: 100,
  pageBytesMax: 1_048_576,
} as const;
const DECISION_OPTION_KEYS = "abcdefgh";
const DECISION_STATES: ReadonlySet<string> = new Set(["open", "decided", "withdrawn"]);
const DECISION_LOCAL_USER = { type: "user", id: "user", label: "User" } as const;
const DECISION_TRANSITION_REFUSALS: Record<string, string> = {
  "answer:decided": "{ref} is decided; reopen it before answering again",
  "answer:withdrawn": "{ref} is withdrawn; reopen it before answering",
  "withdraw:decided": "{ref} is decided; reopen it before withdrawing",
  "withdraw:withdrawn": "{ref} is already withdrawn",
  "reopen:open": "{ref} is already open",
};
/** Each verb's argument fields; anything else is refused, as `extra="forbid"`. */
const DECISION_FIELDS: Record<string, ReadonlySet<string>> = {
  "projects.action_decision_get": new Set(["id"]),
  "projects.action_decisions_get": new Set(["ids", "refs"]),
  "projects.action_decisions_list": new Set(["project_id", "state", "limit", "cursor"]),
  "projects.action_decision_create": new Set([
    "project_id",
    "track_id",
    "title",
    "context",
    "area",
    "options",
    "recommended_key",
    "recommendation",
  ]),
  "projects.action_decision_answer": new Set(["id", "expected_revision", "via", "option_key", "text", "note"]),
  "projects.action_decision_reopen": new Set(["id", "expected_revision", "note"]),
  "projects.action_decision_withdraw": new Set(["id", "expected_revision", "note"]),
  "projects.action_decision_events_list": new Set(["id", "limit", "cursor"]),
};
const DECISION_OPTION_FIELDS: ReadonlySet<string> = new Set(["label", "description"]);

/** A stored decision row: the wire record without its joined answer. */
type StoredDecision = Omit<ActionDecision, "answer"> & { current_answer_id: string | null };

type DecisionChange = {
  action: ActionDecisionEvent["action"];
  state: ActionDecisionState;
  change: "answered" | "reopened" | "withdrawn";
  note: string;
  option_key?: string | null;
  option_label?: string | null;
  text?: string | null;
};

function codePoints(text: string): number {
  return [...text].length;
}

/** A lone UTF-16 surrogate cannot be encoded as UTF-8 (Python `_encodable`). */
function hasLoneSurrogate(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return true;
  }
  return false;
}

/** Unicode category Cc, except the allowed characters. */
function hasControlCharacter(text: string, allowed = ""): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code <= 0x1f || (code >= 0x7f && code <= 0x9f)) && !allowed.includes(ch)) return true;
  }
  return false;
}

const utf8 = new TextEncoder();

function utf8Bytes(text: string | null | undefined): number {
  return text ? utf8.encode(text).length : 0;
}

function decisionEventTextBytes(event: ActionDecisionEvent): number {
  return utf8Bytes(event.option_label) + utf8Bytes(event.text) + utf8Bytes(event.note);
}

function decisionTextBytes(decision: ActionDecision): number {
  let size = [decision.title, decision.context, decision.area, decision.recommendation]
    .map(utf8Bytes)
    .reduce((a, b) => a + b, 0);
  for (const option of decision.options) size += utf8Bytes(option.label) + utf8Bytes(option.description);
  return size + (decision.answer ? decisionEventTextBytes(decision.answer) : 0);
}

function refNumber(decision: { ref: string }): number {
  return Number(decision.ref.slice(2));
}

function defaultProjectMeta(): Array<[string, ProjectMeta]> {
  return [
    ["p1", { id: "p1", name: "Project One", created_at: 1, updated_at: 1, session_count: 0 }],
    ["p2", { id: "p2", name: "Project Two", created_at: 1, updated_at: 1, session_count: 0 }],
  ];
}

type Handler = (payload: unknown) => void;

/**
 * The real `actionItems` runtime bindings (every verb, tracks and decisions included), so a
 * test runtime routes through the real domain functions to the fake backend
 * behind `window.lensElectron`.
 */
export function domainActionItemsRuntime(): LensActionItemsRuntime {
  return {
    list: domain.listActionItems,
    get: domain.getActionItem,
    create: domain.createActionItem,
    createWithLinks: domain.createBoardItemWithLinks,
    movePlanning: domain.moveBoardPlanning,
    reorderTodo: domain.reorderBoardTodo,
    closeBoardItem: domain.closeBoardItem,
    update: domain.updateActionItem,
    delete: domain.deleteActionItem,
    listAssociations: domain.listActionItemAssociations,
    addDocument: domain.addActionItemDocument,
    removeDocument: domain.removeActionItemDocument,
    readDocumentImage: domain.readActionItemDocumentImage,
    addLink: domain.addActionItemLink,
    updateLink: domain.updateActionItemLink,
    removeLink: domain.removeActionItemLink,
    listUpdates: domain.listActionItemUpdates,
    addUpdate: domain.addActionItemUpdate,
    listTracks: domain.listActionTracks,
    createTrack: domain.createActionTrack,
    updateTrack: domain.updateActionTrack,
    reorderTracks: domain.reorderActionTracks,
    deleteTrack: domain.deleteActionTrack,
    listColumns: domain.listActionColumns,
    createColumn: domain.createActionColumn,
    updateColumn: domain.updateActionColumn,
    reorderColumns: domain.reorderActionColumns,
    deleteColumn: domain.deleteActionColumn,
    setColumnFallback: domain.setActionColumnFallback,
    groupIntoStory: domain.groupActionItemsIntoStory,
    getDecision: domain.getActionDecision,
    listDecisions: domain.listActionDecisions,
    createDecision: domain.createActionDecision,
      updateDecisionMetadata: domain.updateActionDecisionMetadata,
      prepareDecisionOutcome: domain.prepareDecisionOutcome,
      recordDecisionOutcome: domain.recordDecisionOutcome,
    answerDecision: domain.answerActionDecision,
    reopenDecision: domain.reopenActionDecision,
    withdrawDecision: domain.withdrawActionDecision,
    listDecisionEvents: domain.listActionDecisionEvents,
    getNeedsBadgeCount: domain.getProjectsNeedsBadgeCount,
  };
}

/** The real `comments` runtime bindings over the same fake backend. */
export function domainCommentsRuntime(): LensCommentsRuntime {
  return {
    review: fileReview,
    ...(commentsOverNexus.use ? { subscribeSubject: commentsOverNexus.use.subscribeSubject, subscribeChanges: commentsOverNexus.use.subscribeChanges } : {}),
    getReplyStatus: domain.getCommentReplyStatus,
    latestEntryId: domain.latestCommentEntryId,
    listThreads: domain.listCommentThreads,
    listTaskSummaries: domain.listCommentTaskSummaries,
    listDecisionSummaries: domain.listCommentDecisionSummaries,
    listProjectDecisionSummaries: domain.listProjectCommentDecisionSummaries,
    listEntries: domain.listCommentEntries,
    openThread: domain.openCommentThread,
    append: domain.appendComment,
    closeThread: domain.closeCommentThread,
    reopenThread: domain.reopenCommentThread,
    listRecipients: domain.listCommentRecipients,
    addRecipient: domain.addCommentRecipient,
    removeRecipient: domain.removeCommentRecipient,
    address: domain.addressComment,
    recordReceipt: domain.recordCommentReceipt,
    observeFile: domain.observeCommentFile,
    listFileChanges: domain.listCommentFileChanges,
    getFileOwner: domain.getCommentFileOwner,
    setFileOwner: domain.setCommentFileOwner,
    listFileUnsent: domain.listCommentFileUnsent,
  };
}

export type FakeActionItemsBackend = ReturnType<typeof createFakeActionItemsBackend>;

export function createFakeActionItemsBackend() {
  const channels = new Map<string, Set<Handler>>();
  const table = new Map<string, PersistedActionItem>();
  /** action_tracks, as action_tracks.py keeps them. */
  const tracks = new Map<string, ActionTrack>();
  const projects = new Set<string>(["p1", "p2"]);
  /** projects rows as projects.list_projects serves them, in list order. */
  const projectMeta = new Map<string, ProjectMeta>(defaultProjectMeta());
  const trackCounter = { value: 0 };
  /** action_decisions, as action_decisions.py keeps them. */
  const decisions = new Map<string, StoredDecision>();
  /** action_decision_events: append-only, never changed or removed. */
  const decisionEvents: ActionDecisionEvent[] = [];
  const decisionCounter = { value: 0 };
  /** action_item_updates: newest first by insertion / clock. */
  const updates = new Map<string, ActionItemUpdate[]>();
  // Only the shared-store fixture uses reversible ticket deletion. Nexus keeps its rows.
  const deletedTickets = new Map<string, { deletion: string; item: PersistedActionItem; updates: ActionItemUpdate[] }>();
  const lastUndo = new Map<string, string>();
  const updateCounter = { value: 0 };
  /** Scopes a test gave columns of their own (anything else reads the built-ins). */
  const columns = new Map<string, ReturnType<typeof builtInColumns>>();

  function projectItemUpdates(item: PersistedActionItem): PersistedActionItem {
    const list = updates.get(item.id) ?? [];
    const first = list[0];
    const latestUpdate: ActionItemLatestUpdate | null = first
      ? {
          id: first.id,
          kind: first.kind,
          body: first.body,
          author: first.author,
          auto: first.auto,
          createdAt: first.createdAt,
        }
      : null;
    return { ...clone(item), latestUpdate, updateCount: list.length };
  }

  function pushUpdate(itemId: string, entry: Omit<ActionItemUpdate, "id" | "itemId" | "createdAt">): ActionItemUpdate {
    updateCounter.value += 1;
    state.clock += 10;
    const created: ActionItemUpdate = {
      id: `upd_${updateCounter.value}`,
      itemId,
      createdAt: state.clock,
      ...entry,
    };
    const list = updates.get(itemId) ?? [];
    list.unshift(created);
    updates.set(itemId, list);
    return created;
  }
  const state = {
    listCalls: 0,
    headSeq: 1,
    updateCalls: [] as Array<{ id: string; patch: Record<string, unknown> }>,
    hold: false,
    held: [] as Array<() => void>,
    clock: 1_000_000,
    /** When set, projects.action_items_list rejects with it (backend offline). */
    failList: null as Error | null,
    /** When set, projects.action_tracks_list rejects with it. */
    failTrackList: null as Error | null,
    trackListCalls: 0,
    holdTracks: false,
    heldTracks: [] as Array<() => void>,
    projectListCalls: 0,
    /** When set, projects.list_projects is held: it answers with the rows as they were when it was asked. */
    holdProjects: false,
    heldProjects: [] as Array<() => void>,
    /** When set, projects.action_item_delete rejects with it (any refusal text). */
    failDelete: null as Error | null,
    holdDeletes: false,
    heldDeletes: [] as Array<() => void>,
    holdGroups: false,
    heldGroups: [] as Array<() => void>,
    /** Every command received, in order (to prove what was and was not called). */
    calls: [] as Array<{ command: string; args: Record<string, unknown> }>,
    /** When set, projects.action_decisions_list rejects with it. */
    failDecisionList: null as Error | null,
    /** When set, decision list reads answer with the rows as they were when asked. */
    holdDecisionReads: false,
    heldDecisionReads: [] as Array<() => void>,
    /** When set, decision writes wait (before applying) until released, in release order. */
    holdDecisionWrites: false,
    heldDecisionWrites: [] as Array<() => void>,
  };

  function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  let lastBadgeCounts: [number, number, number] | null = null;
  let badgeRevision = 0;

  function computeBadgeCounts(): [number, number, number] {
    const activeProjects = new Set<string>();
    for (const [id, meta] of projectMeta.entries()) {
      if (meta.status !== "archived") activeProjects.add(id);
    }
    let openDecisions = 0;
    for (const decision of decisions.values()) {
      if (decision.state === "open" && decision.project_id && activeProjects.has(decision.project_id)) {
        openDecisions += 1;
      }
    }
    let waitingTickets = 0;
    for (const item of table.values()) {
      const scope = item.egregoreProjectId ?? "";
      if (scope && !activeProjects.has(scope)) continue;
      const scopeCols = columns.get(scope) ?? builtInColumns(scope);
      const col = scopeCols.columns.find((c) => c.id === item.status)
        ?? scopeCols.columns.find((c) => c.id === scopeCols.fallback_id);
      const kind = col?.kind ?? "not_started";
      if (kind === "done" || kind === "dropped" || item.status === "ready_for_pm") continue;
      if (needsOversight(item.status) || isPersonAssignee(item.assignee?.id)) {
        waitingTickets += 1;
      }
    }
    return [openDecisions + waitingTickets, openDecisions, waitingTickets];
  }

  function maybeEmitNeedsBadge() {
    const next = computeBadgeCounts();
    if (
      lastBadgeCounts &&
      lastBadgeCounts[0] === next[0] &&
      lastBadgeCounts[1] === next[1] &&
      lastBadgeCounts[2] === next[2]
    ) {
      return;
    }
    lastBadgeCounts = next;
    badgeRevision += 1;
    const payload = {
      id: "projects",
      count: next[0],
      decisions: next[1],
      tickets: next[2],
      revision: badgeRevision,
    };
    const frame = `data: ${JSON.stringify({ type: "CUSTOM", name: "projects_needs_badge_changed", value: payload })}\n\n`;
    for (const handler of channels.get("agui") ?? []) handler(frame);
  }

  function emitFrame(name: string, value: Record<string, unknown>) {
    const frame = `data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`;
    for (const handler of channels.get("agui") ?? []) handler(frame);
    if (name === "action_items_changed" || name === "projects_changed") {
      maybeEmitNeedsBadge();
    }
  }


  function fail(command: string, message: string): never {
    throw new Error(`${command}: ${message}`);
  }

  function projectTracks(projectId: string): ActionTrack[] {
    return [...tracks.values()]
      .filter((track) => track.project_id === projectId)
      .sort((a, b) => a.position - b.position || a.created_at - b.created_at);
  }

  function trackName(command: string, value: unknown): string {
    const name = String(value ?? "").trim();
    if (!name) fail(command, "track name cannot be empty");
    if ([...name].length > 120) fail(command, "track name exceeds 120 characters");
    return name;
  }

  function trackEvent(change: string, track: ActionTrack, extra: Record<string, unknown> = {}) {
    emitFrame("action_items_changed", {
      kind: "track",
      change,
      trackId: track.id,
      projectId: track.project_id,
      ...extra,
    });
  }

  /** As _require_track_of_project. */
  function requireTrackOfProject(command: string, trackId: string, projectId: string) {
    if (!projectId) fail(command, "an action item needs a project to have a track");
    const track = tracks.get(trackId);
    if (!track) fail(command, `action track not found: ${trackId}`);
    if (track.project_id !== projectId) fail(command, `action track ${trackId} belongs to another project`);
  }

  /** As _resolve_update_track: an unchanged trackId is an echo, not a request. */
  function resolveUpdateTrack(
    command: string,
    previous: PersistedActionItem,
    patch: Record<string, unknown>,
    projectId: string,
  ): string | null {
    const oldTrack = previous.trackId ?? null;
    const supplied = "trackId" in patch;
    const raw = patch.trackId;
    const requested = supplied ? (typeof raw === "string" && raw.trim() ? raw.trim() : null) : oldTrack;
    const isRequest = supplied && requested !== oldTrack;
    if (isRequest && requested !== null) {
      requireTrackOfProject(command, requested, projectId);
      return requested;
    }
    if (projectId !== (previous.egregoreProjectId ?? "")) return null;
    return requested;
  }

  // ----- Decisions (C43), as action_decisions.py -----------------------------

  function rejectExtra(command: string, args: unknown, allowed: ReadonlySet<string>) {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      fail(command, "Input should be a valid dictionary");
    }
    for (const key of Object.keys(args as Record<string, unknown>)) {
      if (!allowed.has(key)) fail(command, `${key}: Extra inputs are not permitted`);
    }
  }

  function strictInteger(command: string, value: unknown, field: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      fail(command, `${field}: Input should be a valid integer`);
    }
    return value;
  }

  /**
   * A StrictStr / list argument as the backend's model validates it before
   * any rule: an omitted field takes its default, an explicit null (or any
   * other non-string) is refused.
   */
  function strictText(command: string, value: unknown, field: string, fallback = ""): string {
    if (value === undefined) return fallback;
    if (typeof value !== "string") fail(command, `${field}: Input should be a valid string`);
    return value;
  }

  function strictOptionalText(command: string, value: unknown, field: string): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") fail(command, `${field}: Input should be a valid string`);
    return value;
  }

  function encodable(command: string, value: string, label: string): string {
    if (hasLoneSurrogate(value)) fail(command, `${label} is not valid text`);
    return value;
  }

  function singleLineText(command: string, value: unknown, label: string, max: number, required: boolean): string {
    if (typeof value !== "string") fail(command, `${label} must be text`);
    if (hasControlCharacter(encodable(command, value, label))) fail(command, `${label} contains control characters`);
    const text = value.trim();
    if (required && !text) fail(command, `${label} cannot be empty`);
    if (codePoints(text) > max) fail(command, `${label} exceeds ${max} characters`);
    return text;
  }

  function multilineText(command: string, value: unknown, label: string, max: number): string {
    if (typeof value !== "string") fail(command, `${label} must be text`);
    encodable(command, value, label);
    if (codePoints(value) > max) fail(command, `${label} exceeds ${max} characters`);
    if (hasControlCharacter(value, "\n\t")) fail(command, `${label} contains control characters`);
    return value;
  }

  function entityId(command: string, value: unknown, label: string): string {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) fail(command, `${label} cannot be empty`);
    if (codePoints(text) > 128 || hasControlCharacter(text)) fail(command, `invalid ${label}`);
    return text;
  }

  function validProjectId(command: string, value: unknown): string {
    const text = typeof value === "string" ? value.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/.test(text)) fail(command, "invalid project id");
    return text;
  }

  function expectedRevision(command: string, value: unknown): number {
    const revision = strictInteger(command, value, "expected_revision");
    if (revision === undefined) fail(command, "expected_revision: Field required");
    if (revision < 1 || revision > DECISION_BOUNDS.revisionMax) fail(command, "invalid expected_revision");
    return revision;
  }

  function pageLimit(command: string, value: unknown): number {
    const limit = strictInteger(command, value, "limit");
    if (limit === undefined) return DECISION_BOUNDS.pageLimitDefault;
    if (limit < 1 || limit > DECISION_BOUNDS.pageLimitMax) fail(command, `limit must be 1-${DECISION_BOUNDS.pageLimitMax}`);
    return limit;
  }

  function cursorAfter(command: string, value: unknown): number {
    if (value === undefined || value === null) return 0;
    if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value)) fail(command, "invalid cursor");
    return Number(value);
  }

  /** At most `limit` rows (of up to `limit + 1`) within the byte budget, and whether more remain. */
  function pageOf<T>(rows: T[], limit: number, sizeOf: (row: T) => number): [T[], boolean] {
    const page: T[] = [];
    let used = 0;
    for (const row of rows.slice(0, limit)) {
      const size = sizeOf(row);
      if (page.length > 0 && used + size > DECISION_BOUNDS.pageBytesMax) break;
      page.push(row);
      used += size;
    }
    return [page, page.length < rows.length];
  }

  function decisionView(stored: StoredDecision): ActionDecision {
    const { current_answer_id: answerId, ...decision } = stored;
    const answer = answerId ? decisionEvents.find((event) => event.id === answerId) ?? null : null;
    return clone({ ...decision, answer });
  }

  function decisionEvent(decision: ActionDecision): Record<string, unknown> {
    return {
      kind: "decision",
      decisionId: decision.id,
      projectId: decision.project_id,
      revision: decision.revision,
    };
  }

  /** As action_decision_create_impl: validate everything, then insert. */
  function insertDecision(command: string, args: Record<string, unknown>): ActionDecision {
    rejectExtra(command, args, DECISION_FIELDS["projects.action_decision_create"]);
    // Type checks first, as the backend's model: only an omitted field takes its default.
    const rawOptions = args.options === undefined ? [] : args.options;
    if (!Array.isArray(rawOptions)) fail(command, "options: Input should be a valid list");
    for (const option of rawOptions) rejectExtra(command, option, DECISION_OPTION_FIELDS);
    if (args.title === undefined) fail(command, "title: Field required");
    const rawTitle = strictText(command, args.title, "title");
    const rawContext = strictText(command, args.context, "context");
    const rawArea = strictText(command, args.area, "area");
    const rawRecommendation = strictText(command, args.recommendation, "recommendation");
    const rawDescriptions = rawOptions.map((raw: Record<string, unknown>) => {
      if (raw.label === undefined) fail(command, "label: Field required");
      strictText(command, raw.label, "label");
      return strictText(command, raw.description, "description");
    });
    strictOptionalText(command, args.project_id, "project_id");
    strictOptionalText(command, args.track_id, "track_id");
    strictOptionalText(command, args.recommended_key, "recommended_key");
    const title = singleLineText(command, rawTitle, "decision title", DECISION_BOUNDS.title, true);
    const context = multilineText(command, rawContext, "decision context", DECISION_BOUNDS.context);
    const area = singleLineText(command, rawArea, "decision area", DECISION_BOUNDS.area, false);
    if (rawOptions.length > DECISION_BOUNDS.options) fail(command, `decision options exceed ${DECISION_BOUNDS.options}`);
    const options: ActionDecisionOption[] = [];
    rawOptions.forEach((raw: Record<string, unknown>, index: number) => {
      const label = singleLineText(command, raw.label, "decision option label", DECISION_BOUNDS.optionLabel, true);
      const description = multilineText(
        command,
        rawDescriptions[index],
        "decision option description",
        DECISION_BOUNDS.optionDescription,
      );
      if (options.some((option) => option.label === label)) fail(command, "decision option labels must be unique");
      options.push({ key: DECISION_OPTION_KEYS[index], label, description });
    });
    const recommendedKey = args.recommended_key ?? null;
    if (recommendedKey !== null && !options.some((option) => option.key === recommendedKey)) {
      fail(command, "recommended_key must be one of the option keys");
    }
    const recommendation = multilineText(
      command,
      rawRecommendation,
      "decision recommendation",
      DECISION_BOUNDS.recommendation,
    );
    const projectId = args.project_id == null ? null : validProjectId(command, args.project_id);
    const trackId = args.track_id == null ? null : entityId(command, args.track_id, "track id");
    if (trackId !== null && projectId === null) fail(command, "a decision needs a project to have a track");
    if (projectId !== null && !projects.has(projectId)) fail(command, `project not found: ${projectId}`);
    if (trackId !== null) {
      const track = tracks.get(trackId);
      if (!track) fail(command, `action track not found: ${trackId}`);
      if (track.project_id !== projectId) fail(command, `action track ${trackId} belongs to another project`);
    }
    decisionCounter.value += 1;
    state.clock += 1000;
    const stored: StoredDecision = {
      id: `decision-${decisionCounter.value}`,
      ref: `D-${decisionCounter.value}`,
      project_id: projectId,
      track_id: trackId,
      title,
      context,
      area,
      options,
      recommended_key: recommendedKey as string | null,
      recommendation,
      state: "open",
      origin: "local_user",
      asked_by: { ...DECISION_LOCAL_USER },
      current_answer_id: null,
      revision: 1,
      created_at: state.clock,
      updated_at: state.clock,
      decided_at: null,
    };
    decisions.set(stored.id, stored);
    return decisionView(stored);
  }

  function refuseTransition(command: string, verb: string, decision: ActionDecision) {
    const refusal = DECISION_TRANSITION_REFUSALS[`${verb}:${decision.state}`];
    if (refusal) fail(command, refusal.replace("{ref}", decision.ref));
  }

  /** As _transition: not found, then a stale revision (conflict), then `decide`. */
  async function transitionDecision(
    command: string,
    id: string,
    expected: number,
    decide: (decision: ActionDecision) => DecisionChange,
  ) {
    const stored = decisions.get(id);
    if (!stored) fail(command, `action decision not found: ${id}`);
    const current = decisionView(stored);
    if (current.revision !== expected) return { status: "conflict", decision: current };
    const change = decide(current);
    const revision = current.revision + 1;
    state.clock += 1000;
    const number = decisionEvents.filter((event) => event.decision_id === id).length + 1;
    const event: ActionDecisionEvent = {
      id: `${id}-event-${number}`,
      decision_id: id,
      number,
      action: change.action,
      option_key: change.option_key ?? null,
      option_label: change.option_label ?? null,
      text: change.text ?? null,
      note: change.note,
      by: { ...DECISION_LOCAL_USER },
      source: "local_user",
      decision_revision: revision,
      created_at: state.clock,
    };
    decisionEvents.push(event);
    const decided = change.state === "decided";
    const wasTerminal = comments.terminal("decision", id) !== null;
    decisions.set(id, {
      ...stored,
      state: change.state,
      current_answer_id: decided ? event.id : null,
      revision,
      updated_at: state.clock,
      decided_at: decided ? state.clock : null,
    });
    const updated = decisionView(decisions.get(id)!);
    if (commentsOverNexus.use) await commentsOverNexus.use.decisionChanged(updated);
    comments.subjectStateChanged("decision", id, wasTerminal);
    emitFrame("action_items_changed", { ...decisionEvent(updated), change: change.change });
    return { status: "ok", decision: updated };
  }

  async function changeTicketDiscussions(item: PersistedActionItem, previous: PersistedActionItem) {
    try {
      await commentsOverNexus.use?.ticketChanged(item);
    } catch (error) {
      if (table.get(item.id) === item) table.set(item.id, previous);
      throw error;
    }
  }

  async function heldDecisionWrite() {
    if (state.holdDecisionWrites) await new Promise<void>((resolve) => state.heldDecisionWrites.push(resolve));
  }

  const comments = createFakeCommentsStore({
    emitFrame,
    tasks: table,
    decisions,
    now: () => {
      state.clock += 1000;
      return state.clock;
    },
  });

  async function invoke(command: string, args: Record<string, unknown>) {
    state.calls.push({ command, args: clone(args) });
    switch (command) {
      // As action_columns.py for a scope nobody customised: the seven built-in
      // columns, Todo as the start column (the board's columns are then read,
      // so "done" resolves to the scope's done-kind column).
      case "projects.action_columns_list": {
        const scope = typeof args.project_scope === "string" ? args.project_scope : "";
        return clone(columns.get(scope) ?? builtInColumns(scope));
      }
      // As action_columns.py's update, for the flags a test changes (name, colour, count in metrics).
      case "projects.action_column_update": {
        const scope = typeof args.project_scope === "string" ? args.project_scope : "";
        const board = clone(columns.get(scope) ?? builtInColumns(scope));
        const column = board.columns.find((entry) => entry.id === args.id);
        if (!column) fail(command, `column not found on this board: ${String(args.id)}`);
        if (typeof args.name === "string") column.name = args.name;
        if (typeof args.colour === "string") column.colour = args.colour;
        if (typeof args.counts_in_metrics === "boolean") column.counts_in_metrics = args.counts_in_metrics;
        columns.set(scope, board);
        emitFrame("action_items_changed", { kind: "column", change: "updated", projectScope: scope, columnId: column.id });
        return clone(board);
      }
      case "projects.list_projects": {
        state.projectListCalls += 1;
        const listed = [...projectMeta.values()].map(clone);
        if (state.holdProjects) await new Promise<void>((resolve) => state.heldProjects.push(resolve));
        return { projects: listed };
      }
      case "board.items_list": {
        state.listCalls += 1;
        if (state.failList) throw state.failList;
        const snapshotSeq = state.headSeq;
        const items = [...table.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(projectItemUpdates);
        if (state.hold) await new Promise<void>((resolve) => state.held.push(resolve));
        return { items, headSeq: snapshotSeq };
      }
      case "board.item_get": {
        const rawId = typeof args.id === "string" ? args.id.trim() : "";
        const rawRef = typeof args.ref === "string" ? args.ref.trim().toUpperCase() : "";
        const item =
          (rawId ? table.get(rawId) : undefined) ??
          (rawRef ? [...table.values()].find((it) => it.ref?.toUpperCase() === rawRef) : undefined);
        if (!item) {
          throw Object.assign(new Error(`${command}: Unknown board item: ${rawId || rawRef}`), {
            code: "NOT_FOUND",
          });
        }
        return projectItemUpdates(item);
      }
      case "board.items_get": {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : [];
        const refs = Array.isArray(args.refs) ? args.refs.map((r) => String(r).toUpperCase()) : [];
        const found: PersistedActionItem[] = [];
        const seen = new Set<string>();
        for (const id of ids) {
          const item = table.get(id);
          if (item && !seen.has(item.id)) {
            seen.add(item.id);
            found.push(projectItemUpdates(item));
          }
        }
        for (const ref of refs) {
          const item = [...table.values()].find((it) => it.ref?.toUpperCase() === ref);
          if (item && !seen.has(item.id)) {
            seen.add(item.id);
            found.push(projectItemUpdates(item));
          }
        }
        return { items: found };
      }
      case "board.items_links": {
        const pid = String(args.projectId ?? "");
        const kinds = Array.isArray(args.kinds) ? new Set(args.kinds.map(String)) : null;
        const linksByItemId: Record<string, unknown[]> = {};
        for (const item of table.values()) {
          if (item.egregoreProjectId !== pid) continue;
          const active = (item.boardLinks ?? []).filter(
            (lnk) => lnk.state === "active" && (!kinds || kinds.has(lnk.kind)),
          );
          if (active.length) linksByItemId[item.id] = clone(active);
        }
        return { projectId: pid, linksByItemId };
      }
      case "board.item_create": {
        const item = clone(args.item as PersistedActionItem);
        if (deletedTickets.has(item.id)) fail(command, "Deleted ticket ID is reserved");
        const trackId = typeof item.trackId === "string" && item.trackId.trim() ? item.trackId.trim() : null;
        if (trackId) requireTrackOfProject(command, trackId, item.egregoreProjectId ?? "");
        item.trackId = trackId;
        table.set(item.id, item);
        emitFrame("action_items_changed", {
          id: item.id,
          created: true,
          ...(trackId ? { trackId } : {}),
        });
        return clone(item);
      }
      case "board.item_move_planning": {
        const id = String(args.itemId);
        const old = table.get(id);
        const status = args.targetStatus;
        if (!old || !["backlog", "todo"].includes(old.status) || (status !== "backlog" && status !== "todo"))
          return { ok: false, message: "Invalid planning move" };
        const item = { ...old, status, updatedAt: state.clock += 1000 };
        table.set(id, item);
        emitFrame("action_items_changed", { id, updated: true });
        return { ok: true, item: clone(item) };
      }
      case "board.item_update": {
        const id = String(args.id);
        const previous = table.get(id);
        if (!previous) throw new Error(`action item not found: ${id}`);
        // The store's expected-project precondition (before any write or event).
        if (typeof args.expectedProjectId === "string" && (previous.egregoreProjectId ?? "") !== args.expectedProjectId) {
          throw new Error(`action_item_project_mismatch: action item ${id} is not in the expected project; nothing was written`);
        }
        const patch = { ...(args.patch as Record<string, unknown>) };
        state.updateCalls.push({ id, patch: clone(patch) });
        state.clock += 1000;
        patch.updatedAt = state.clock;
        if (patch.status === "done" && !patch.completedAt) patch.completedAt = state.clock;
        // As the store: time in status is its own, restarted only by a change of column.
        delete patch.statusChangedAt;
        if (typeof patch.status === "string" && patch.status !== previous.status) patch.statusChangedAt = state.clock;
        const item = { ...previous, ...patch, id } as PersistedActionItem;
        item.trackId = resolveUpdateTrack(command, previous, patch, item.egregoreProjectId ?? "");
        const wasTerminal = comments.terminal("task", id) !== null;
        table.set(id, item);
        if (previous.status !== item.status) {
          if (commentsOverNexus.use) await changeTicketDiscussions(item, previous);
          pushUpdate(id, {
            kind: "status_change",
            body: `Status: ${previous.status || "none"} -> ${item.status}`,
            findings: [],
            author: "system",
            source: "auto",
            auto: true,
            busMessageId: null,
          });
        }
        const prevAssignee = previous.assignee?.id ?? "";
        const nextAssignee = item.assignee?.id ?? "";
        if (prevAssignee !== nextAssignee) {
          pushUpdate(id, {
            kind: "assignee_change",
            body: nextAssignee ? `Assigned to ${nextAssignee}` : "Unassigned",
            findings: [],
            author: "system",
            source: "auto",
            auto: true,
            busMessageId: null,
          });
        }
        comments.subjectStateChanged("task", id, wasTerminal);
        const previousTrack = previous.trackId ?? null;
        emitFrame("action_items_changed", {
          id,
          updated: true,
          ...(previousTrack !== item.trackId
            ? { trackChanged: true, trackId: item.trackId, previousTrackId: previousTrack }
            : {}),
        });
        return projectItemUpdates(item);
      }
      case "board.item_close": {
        const id = String(args.itemId ?? args.id ?? "");
        const previous = table.get(id);
        if (!previous) return { ok: false, code: "NOT_FOUND", message: `Unknown board item: ${id}` };
        if (typeof args.expectedProjectId === "string" && (previous.egregoreProjectId ?? "") !== args.expectedProjectId) {
          return { ok: false, code: "STALE_CONFLICT", message: `Target ticket project changed before close (item ${id}).` };
        }
        if (typeof args.expectedUpdatedAt === "number" && previous.updatedAt !== args.expectedUpdatedAt) {
          return { ok: false, code: "STALE_CONFLICT", message: `Target ticket was modified before close (item ${id}).` };
        }
        const outcome = args.outcome === "abandoned" ? "abandoned" : "done";
        const targetStatus = typeof args.status === "string" && args.status
          ? args.status
          : outcome === "abandoned" ? "cancelled" : "done";
        state.clock += 1000;
        const item: PersistedActionItem = {
          ...previous,
          status: targetStatus as PersistedActionItem["status"],
          updatedAt: state.clock,
          statusChangedAt: previous.status !== targetStatus ? state.clock : previous.statusChangedAt,
          completedAt: outcome === "done" ? (previous.completedAt ?? state.clock) : null,
        };
        const wasTerminal = comments.terminal("task", id) !== null;
        table.set(id, item);
        if (previous.status !== item.status) {
          if (commentsOverNexus.use) await changeTicketDiscussions(item, previous);
          pushUpdate(id, {
            kind: "status_change",
            body: `Status: ${previous.status || "none"} -> ${item.status}`,
            findings: [],
            author: "system",
            source: "auto",
            auto: true,
            busMessageId: null,
          });
        }
        comments.subjectStateChanged("task", id, wasTerminal);
        emitFrame("action_items_changed", { id, updated: true });
        return { ok: true, canonicalItem: projectItemUpdates(item) };
      }
      // As action_items.py: one write, refused as a whole.
      case "projects.action_items_group_into_story": {
        const projectId = String(args.project_id ?? "");
        const title = String(args.title ?? "").trim();
        const ids = Array.isArray(args.item_ids) ? args.item_ids.map(String) : [];
        if (!title) fail(command, "story title cannot be empty");
        if (!ids.length) fail(command, "pick at least one ticket to group into a story");
        for (const id of ids) {
          const item = table.get(id);
          if (!item) fail(command, `ticket not found: ${id}`);
          if ((item.egregoreProjectId ?? "") !== projectId) fail(command, `${item.ref ?? id} is in another project: a story holds tickets of its own project`);
          if (item.idea) fail(command, `${item.ref ?? id} is in Ideas: promote it first`);
          const seen = (args.expected_updated_at as Record<string, number> | undefined)?.[id];
          if (seen !== undefined && item.updatedAt !== seen) fail(command, `${item.ref ?? id} changed since you picked it: nothing was grouped. Review it and pick again.`);
          if (item.parent_id && (args.expected_parent_ids as Record<string, string> | undefined)?.[id] !== item.parent_id) {
            fail(command, `${item.ref ?? id} is already in a story: nothing was grouped`);
          }
        }
        if (state.holdGroups) await new Promise<void>((resolve) => state.heldGroups.push(resolve));
        state.clock += 1000;
        const storyId = `story-${state.clock}`;
        if (deletedTickets.has(storyId)) fail(command, "Deleted ticket ID is reserved");
        const story = {
          ...clone(table.get(ids[0]!)!),
          id: storyId, ref: null, title, description: "", kind: "story", idea: false, parent_id: null,
          status: typeof args.status === "string" && args.status ? args.status : "todo",
          createdAt: state.clock, updatedAt: state.clock, statusChangedAt: state.clock, completedAt: null, labels: [],
        } as PersistedActionItem;
        table.set(storyId, story);
        const items = ids.map((id) => {
          const previous = table.get(id)!;
          const next = { ...previous, parent_id: storyId, updatedAt: Math.max(state.clock, previous.updatedAt + 1) };
          table.set(id, next);
          return projectItemUpdates(next);
        });
        emitFrame("action_items_changed", { id: storyId, created: true, grouped: ids });
        return { story: projectItemUpdates(story), items };
      }
      case "projects.action_item_updates_list": {
        const itemId = String(args.item_id ?? "").trim();
        if (!itemId) fail(command, "item_id cannot be empty");
        return { updates: (updates.get(itemId) ?? []).map(clone) };
      }
      case "projects.action_item_update_add": {
        const itemId = String(args.item_id ?? "").trim();
        if (!itemId || !table.has(itemId)) fail(command, `action item not found: ${itemId}`);
        const body = String(args.body ?? "").trim();
        if (!body) fail(command, "body cannot be empty");
        const kind = (typeof args.kind === "string" ? args.kind : "note") as ActionItemUpdateKind;
        const findings = Array.isArray(args.findings) ? args.findings.map(String) : [];
        const author = typeof args.author === "string" && args.author.trim() ? args.author.trim() : "user";
        const source = (typeof args.source === "string" ? args.source : "ui") as ActionItemUpdateSource;
        const busMessageId = typeof args.bus_message_id === "string" ? args.bus_message_id : null;
        const created = pushUpdate(itemId, { kind, body, findings, author, source, auto: false, busMessageId });
        emitFrame("action_items_changed", { id: itemId, updated: true, updateAdded: true, updateId: created.id });
        return clone(created);
      }
      case "board.item_delete": {
        const id = String(args.id);
        if (state.holdDeletes) await new Promise<void>((resolve) => state.heldDeletes.push(resolve));
        if (state.failDelete) throw state.failDelete;
        const item = table.get(id);
        if (commentsOverNexus.use && !item) fail(command, `Unknown board item: ${id}`);
        const threadCount = comments.taskThreadCount(id);
        if (threadCount > 0 && args.deleteThreads !== true) {
          const noun = threadCount === 1 ? "comment thread" : "comment threads";
          throw new Error(
            `${command}: action item ${id} has ${threadCount} ${noun}; pass delete_threads to delete them with it`,
          );
        }
        const deletion = commentsOverNexus.use ? crypto.randomUUID() : undefined;
        if (deletion && item) {
          deletedTickets.set(id, { deletion, item: clone(item), updates: clone(updates.get(id) ?? []) });
        } else if (threadCount) {
          comments.deleteTaskThreads(id);
        }
        updates.delete(id);
        table.delete(id);
        emitFrame("action_items_changed", {
          id,
          deleted: true,
          ...(threadCount && !commentsOverNexus.use ? { threadsDeleted: threadCount } : {}),
        });
        if (threadCount) {
          emitFrame("comment_threads_changed", {
            threadId: null,
            subjectKind: "task",
            subjectKey: id,
            change: "subject_deleted",
            threadCount,
          });
        }
        return { ok: true, deleted: true, id, ...(deletion && { deletion }) };
      }
      case "board.item_undo_delete": {
        const { id, deletion } = args;
        if (typeof id !== "string" || !id || typeof deletion !== "string" || !deletion) {
          return { ok: false, code: "INVALID_ARGS", message: "Missing ticket ID or deletion" };
        }
        const saved = deletedTickets.get(id);
        const restored = { ok: true, restored: true, id, deletion, skippedLinks: [] };
        if (!saved) {
          if (lastUndo.get(id) === deletion) return restored;
          if (lastUndo.has(id)) return { ok: false, code: "CHANGED", message: "This ticket changed after deletion" };
          return { ok: false, code: "NOT_FOUND", message: "There is no saved deletion for this ticket" };
        }
        if (saved.deletion !== deletion) return { ok: false, code: "DELETED_AGAIN", message: "The ticket was deleted again" };
        if (table.has(id)) return { ok: false, code: "CHANGED", message: "This ticket changed after deletion" };
        table.set(id, saved.item);
        updates.set(id, saved.updates);
        deletedTickets.delete(id);
        lastUndo.set(id, deletion);
        emitFrame("action_items_changed", { id, restored: true });
        emitFrame("comment_threads_changed", { threadId: null, subjectKind: "task", subjectKey: id, change: "subject_state" });
        return restored;
      }
      case "projects.action_tracks_list": {
        state.trackListCalls += 1;
        if (state.failTrackList) throw state.failTrackList;
        const projectId = args.project_id;
        const listed = (
          typeof projectId === "string"
            ? projectTracks(projectId)
            : [...projects].flatMap((id) => projectTracks(id))
        ).map(clone);
        if (state.holdTracks) await new Promise<void>((resolve) => state.heldTracks.push(resolve));
        return { tracks: listed };
      }
      case "projects.action_track_create": {
        const projectId = String(args.project_id ?? "");
        if (!projects.has(projectId)) fail(command, `project not found: ${projectId}`);
        const name = trackName(command, args.name);
        trackCounter.value += 1;
        state.clock += 1000;
        const track: ActionTrack = {
          id: `track-${trackCounter.value}`,
          ref: `TR-${trackCounter.value}`,
          project_id: projectId,
          name,
          summary: typeof args.summary === "string" ? args.summary : "",
          position: projectTracks(projectId).length,
          state: "active",
          created_at: state.clock,
          updated_at: state.clock,
        };
        tracks.set(track.id, track);
        trackEvent("created", track);
        return clone(track);
      }
      case "projects.action_track_update": {
        const track = tracks.get(String(args.id));
        if (!track) fail(command, `action track not found: ${String(args.id)}`);
        if (args.state !== undefined && args.state !== "active" && args.state !== "archived") {
          fail(command, "invalid track state: must be active or archived");
        }
        const next: ActionTrack = {
          ...track,
          ...(args.name !== undefined ? { name: trackName(command, args.name) } : {}),
          ...(args.summary !== undefined ? { summary: String(args.summary) } : {}),
          ...(args.state !== undefined ? { state: args.state as ActionTrack["state"] } : {}),
          updated_at: (state.clock += 1000),
        };
        tracks.set(next.id, next);
        trackEvent("updated", next);
        return clone(next);
      }
      case "projects.action_tracks_reorder": {
        const projectId = String(args.project_id ?? "");
        const ids = (args.track_ids as string[]) ?? [];
        const current = projectTracks(projectId).map((track) => track.id);
        const exact =
          ids.length === current.length &&
          new Set(ids).size === ids.length &&
          ids.every((id) => current.includes(id));
        if (!exact) fail(command, "track_ids must list every track of the project exactly once");
        ids.forEach((id, position) => {
          const track = tracks.get(id)!;
          tracks.set(id, { ...track, position });
        });
        emitFrame("action_items_changed", {
          kind: "track",
          change: "reordered",
          projectId,
          trackIds: ids,
        });
        return { tracks: projectTracks(projectId).map(clone) };
      }
      case "projects.action_track_delete": {
        const track = tracks.get(String(args.id));
        if (!track) fail(command, `action track not found: ${String(args.id)}`);
        // As _refuse_if_decisions_name: before any task is detached or any frame.
        const naming = [...decisions.values()].filter((decision) => decision.track_id === track.id).length;
        if (naming > 0) {
          const noun = naming === 1 ? "decision refers" : "decisions refer";
          fail(command, `action track ${track.ref} cannot be deleted: ${naming} ${noun} to it; archive the track instead`);
        }
        let cleared = 0;
        for (const [id, item] of table) {
          if (item.trackId === track.id) {
            table.set(id, { ...item, trackId: null, updatedAt: (state.clock += 1000) });
            cleared += 1;
          }
        }
        tracks.delete(track.id);
        projectTracks(track.project_id).forEach((other, position) =>
          tracks.set(other.id, { ...other, position }),
        );
        trackEvent("deleted", track, { clearedTaskCount: cleared });
        return { id: track.id, project_id: track.project_id, cleared_task_count: cleared };
      }
      case "projects.action_decision_get": {
        rejectExtra(command, args, DECISION_FIELDS[command]);
        const id = entityId(command, args.id, "decision id");
        const stored = decisions.get(id);
        if (!stored) fail(command, `action decision not found: ${id}`);
        return clone(decisionView(stored));
      }
      case "projects.action_decisions_list": {
        rejectExtra(command, args, DECISION_FIELDS[command]);
        const projectId = args.project_id == null ? null : validProjectId(command, args.project_id);
        const stateFilter = args.state == null ? null : String(args.state);
        if (stateFilter !== null && !DECISION_STATES.has(stateFilter)) {
          fail(command, "invalid decision state: must be open, decided or withdrawn");
        }
        const limit = pageLimit(command, args.limit);
        const after = cursorAfter(command, args.cursor);
        if (state.failDecisionList) throw state.failDecisionList;
        const scoped = [...decisions.values()].filter((d) => projectId === null || d.project_id === projectId);
        const counts = { open: 0, decided: 0, withdrawn: 0 };
        for (const decision of scoped) counts[decision.state] += 1;
        const rows = scoped
          .filter((d) => (stateFilter === null || d.state === stateFilter) && refNumber(d) > after)
          .sort((a, b) => refNumber(a) - refNumber(b))
          .slice(0, limit + 1)
          .map(decisionView);
        const [page, hasMore] = pageOf(rows, limit, decisionTextBytes);
        const result = {
          decisions: page,
          counts,
          has_more: hasMore,
          next_cursor: hasMore ? String(refNumber(page[page.length - 1])) : null,
        };
        if (state.holdDecisionReads) await new Promise<void>((resolve) => state.heldDecisionReads.push(resolve));
        return clone(result);
      }
      case "projects.action_decision_create": {
        await heldDecisionWrite();
        const created = insertDecision(command, args);
        emitFrame("action_items_changed", { ...decisionEvent(created), change: "created" });
        return created;
      }
      case "projects.action_decision_answer": {
        rejectExtra(command, args, DECISION_FIELDS[command]);
        const id = entityId(command, args.id, "decision id");
        const expected = expectedRevision(command, args.expected_revision);
        const via = args.via;
        if (via !== "approve" && via !== "change") fail(command, "via must be approve or change");
        const note = multilineText(command, strictText(command, args.note, "note"), "decision note", DECISION_BOUNDS.note);
        let optionKey: string | null = null;
        let text: string | null = null;
        if (via === "approve") {
          if (args.option_key != null || args.text != null) {
            fail(command, "approve takes no option_key or text; it selects the stored recommendation");
          }
        } else {
          if ((args.option_key == null) === (args.text == null)) {
            fail(command, "change takes exactly one of option_key or text");
          }
          if (args.option_key != null) {
            const key = args.option_key;
            if (typeof key !== "string" || !key || codePoints(key) > 8 || hasControlCharacter(key)) {
              fail(command, "invalid option_key");
            }
            optionKey = key;
          } else {
            text = multilineText(command, args.text, "answer text", DECISION_BOUNDS.answerText);
            if (!text.trim()) fail(command, "answer text cannot be empty");
          }
        }
        await heldDecisionWrite();
        return transitionDecision(command, id, expected, (decision) => {
          refuseTransition(command, "answer", decision);
          let key = optionKey;
          if (via === "approve") {
            if (decision.recommended_key === null) fail(command, `${decision.ref} has no recommended option to approve`);
            key = decision.recommended_key;
          }
          let label: string | null = null;
          if (key !== null) {
            const option = decision.options.find((candidate) => candidate.key === key);
            if (!option) fail(command, `${decision.ref} has no option ${key}`);
            label = option.label;
          }
          return { action: via, state: "decided", change: "answered", note, option_key: key, option_label: label, text };
        });
      }
      case "projects.action_decision_reopen":
      case "projects.action_decision_withdraw": {
        rejectExtra(command, args, DECISION_FIELDS[command]);
        const id = entityId(command, args.id, "decision id");
        const expected = expectedRevision(command, args.expected_revision);
        const note = multilineText(command, strictText(command, args.note, "note"), "decision note", DECISION_BOUNDS.note);
        const verb = command === "projects.action_decision_reopen" ? "reopen" : "withdraw";
        await heldDecisionWrite();
        return transitionDecision(command, id, expected, (decision) => {
          refuseTransition(command, verb, decision);
          return verb === "reopen"
            ? { action: "reopen", state: "open", change: "reopened", note }
            : { action: "withdraw", state: "withdrawn", change: "withdrawn", note };
        });
      }
      case "projects.action_decision_events_list": {
        rejectExtra(command, args, DECISION_FIELDS[command]);
        const id = entityId(command, args.id, "decision id");
        const limit = pageLimit(command, args.limit);
        const after = cursorAfter(command, args.cursor);
        if (!decisions.has(id)) fail(command, `action decision not found: ${id}`);
        const all = decisionEvents.filter((event) => event.decision_id === id);
        const [page, hasMore] = pageOf(
          all.filter((event) => event.number > after).slice(0, limit + 1),
          limit,
          decisionEventTextBytes,
        );
        return clone({
          decision_id: id,
          events: page,
          total: all.length,
          has_more: hasMore,
          next_cursor: hasMore ? String(page[page.length - 1].number) : null,
        });
      }
      case "projects.ref_lookup": {
        // As refs.py, for the aliases this fake keeps: D-<n> and T-<n>.
        const ref = typeof args.ref === "string" ? args.ref : "";
        if (!/^(?:D|T)-[1-9]\d*$/.test(ref)) fail(command, "invalid reference: expected T-<n>, TR-<n>, TH-<n>, TH-<n>#<m> or D-<n>");
        const none = { task: null, track: null, thread: null, comment: null, decision: null };
        const decision = [...decisions.values()].find((stored) => stored.ref === ref);
        if (decision) return clone({ ...none, ref, kind: "decision", decision: decisionView(decision) });
        const task = [...table.values()].find((item) => item.ref === ref);
        if (task) return clone({ ...none, ref, kind: "task", task });
        return fail(command, `reference not found: ${ref}`);
      }
      case "projects.needs_badge_count": {
        const next = computeBadgeCounts();
        if (
          !lastBadgeCounts ||
          lastBadgeCounts[0] !== next[0] ||
          lastBadgeCounts[1] !== next[1] ||
          lastBadgeCounts[2] !== next[2]
        ) {
          lastBadgeCounts = next;
          badgeRevision += 1;
        }
        return {
          count: next[0],
          decisions: next[1],
          tickets: next[2],
          revision: badgeRevision,
        };
      }
      case "projects.action_item_associations_list": {
        const itemId = String(args.item_id ?? "");
        return {
          item_id: itemId,
          documents: [],
          links: [],
          blocked: false,
          blocked_by_refs: [],
        };
      }
      default: {
        if (command.startsWith("comments.")) {
          const handled = await comments.handle(command, args);
          if (handled !== undefined) return handled;
        }
        throw new Error(`unexpected command ${command}`);
      }
    }
  }

  return {
    channels,
    table,
    columns,
    tracks,
    projects,
    decisions,
    decisionEvents,
    state,
    comments,
    emitFrame,
    /** The backend entry point, for tests that route `invokeBackend` here. */
    invoke,
    install() {
      window.lensElectron = {
        invoke: (command: string, args?: Record<string, unknown>) =>
          invoke(command, args ?? {}),
        on: (event: string, handler: Handler) => {
          const set = channels.get(event) ?? new Set<Handler>();
          set.add(handler);
          channels.set(event, set);
          return () => set.delete(handler);
        },
      } as unknown as NonNullable<Window["lensElectron"]>;
    },
    releaseHeld(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.held.splice(0, count)) resolve();
    },
    releaseHeldGroups(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldGroups.splice(0, count)) resolve();
    },
    releaseHeldDeletes(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldDeletes.splice(0, count)) resolve();
    },
    releaseHeldTracks(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldTracks.splice(0, count)) resolve();
    },
    releaseHeldProjects(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldProjects.splice(0, count)) resolve();
    },
    releaseHeldDecisionReads(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldDecisionReads.splice(0, count)) resolve();
    },
    releaseHeldDecisionWrites(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldDecisionWrites.splice(0, count)) resolve();
    },
    /**
     * Store a decision as the backend's create would (same rules and refusals),
     * without a frame or a recorded call. `input` takes the create arguments.
     */
    seedDecision(input: Parameters<typeof domain.createActionDecision>[0]): ActionDecision {
      return insertDecision("seedDecision", { ...input } as Record<string, unknown>);
    },
    projectMeta,
    /** Add a project (appended to the list), as projects.create_project; emits projects_changed when asked. */
    seedProject(meta: Pick<ProjectMeta, "id" | "name"> & Partial<ProjectMeta>, { emit = false } = {}) {
      projects.add(meta.id);
      projectMeta.set(meta.id, { created_at: 1, updated_at: 1, session_count: 0, ...meta });
      if (emit) emitFrame("projects_changed", { id: meta.id, created: true });
    },
    /** Rename a project and emit projects_changed after the write, as projects.update_project. */
    renameProject(id: string, name: string) {
      const current = projectMeta.get(id);
      if (!current) throw new Error(`project not found: ${id}`);
      projectMeta.set(id, { ...current, name, updated_at: current.updated_at + 1 });
      emitFrame("projects_changed", { id, updated: true });
    },
    /** Store a track directly, as the backend holds it. */
    seedTrack(input: Partial<ActionTrack> & Pick<ActionTrack, "project_id" | "name">): ActionTrack {
      trackCounter.value += 1;
      const track: ActionTrack = {
        id: input.id ?? `track-${trackCounter.value}`,
        ref: input.ref ?? `TR-${trackCounter.value}`,
        summary: "",
        position: projectTracks(input.project_id).length,
        state: "active",
        created_at: trackCounter.value,
        updated_at: trackCounter.value,
        ...input,
      };
      tracks.set(track.id, track);
      return clone(track);
    },
    reset() {
      channels.clear();
      table.clear();
      deletedTickets.clear();
      lastUndo.clear();
      columns.clear();
      state.listCalls = 0;
      state.updateCalls = [];
      state.hold = false;
      state.held = [];
      state.clock = 1_000_000;
      state.failList = null;
      state.calls = [];
      state.failTrackList = null;
      state.failDelete = null;
      state.holdDeletes = false;
      state.holdGroups = false;
      state.heldGroups = [];
      state.heldDeletes = [];
      state.trackListCalls = 0;
      state.holdTracks = false;
      state.heldTracks = [];
      tracks.clear();
      projects.clear();
      projects.add("p1");
      projects.add("p2");
      projectMeta.clear();
      for (const [id, meta] of defaultProjectMeta()) projectMeta.set(id, meta);
      state.projectListCalls = 0;
      state.holdProjects = false;
      state.heldProjects = [];
      trackCounter.value = 0;
      decisions.clear();
      decisionEvents.length = 0;
      decisionCounter.value = 0;
      updates.clear();
      updateCounter.value = 0;
      state.failDecisionList = null;
      state.holdDecisionReads = false;
      state.heldDecisionReads = [];
      state.holdDecisionWrites = false;
      state.heldDecisionWrites = [];
      lastBadgeCounts = null;
      badgeRevision = 0;
      comments.reset();
    },
  };
}
