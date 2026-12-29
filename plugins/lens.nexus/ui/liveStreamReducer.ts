/**
 * Pure live-stream reducer for Lens (zero DOM, Worker, React, or Electron imports).
 *
 * Input events in, compact change-only patches out. Designed to run inside a
 * per-window Web Worker today, move once into the host process for all windows
 * and the phone later, and survive the retirement of the Python bridge.
 */

export const FLOWING_TEXT_PATCH_INTERVAL_MS = 50; // <= 20 patches/s for flowing text
export const DEFAULT_VISIBLE_ROW_LIMIT = 300;
export const DEFAULT_MAX_PATCH_ROWS = 16;
export const DEFAULT_MAX_TEXT_CHUNK_CHARS = 4096;

export type StreamRowRole = "user" | "assistant" | "agent" | "tool" | "system" | string;

export type StreamCursor =
  | string
  | {
      readonly row_id: string;
      readonly seq?: number | null;
    };

export type ReducedStreamRow = {
  readonly id: string;
  readonly occurrenceId?: string;
  readonly role: StreamRowRole;
  readonly text: string;
  readonly helperId?: string;
  readonly parentTurnId?: string;
  readonly turnId?: string;
  readonly stepNumber?: number | null;
  readonly stepId?: string;
  readonly when: number;
  readonly tool?: string;
  readonly toolArgs?: string;
  readonly stepText?: string | null;
  readonly status?: string;
  readonly settled?: boolean;
  readonly optimistic?: boolean;
  readonly revision: number;
};

export type RailSummary = {
  readonly agentId: string;
  readonly laneKey: string;
  readonly working: boolean;
  readonly waiting: boolean;
  readonly turnFailed: boolean;
  readonly unread: number;
  readonly currentStep: string | null;
};

export type TextChunk = {
  readonly rowId: string;
  readonly revision: number;
  readonly offset: number;
  readonly totalLength: number;
  readonly text: string;
  readonly done: boolean;
};

export type RowMetadataPatch = {
  readonly id: string;
  readonly revision: number;
  readonly occurrenceId?: string;
  readonly role: StreamRowRole;
  readonly helperId?: string;
  readonly parentTurnId?: string;
  readonly turnId?: string;
  readonly stepNumber?: number | null;
  readonly stepId?: string;
  readonly when: number;
  readonly tool?: string;
  readonly status?: string;
  readonly settled?: boolean;
  readonly optimistic?: boolean;
};

export type RawStreamInput =
  | {
      readonly type: "stream_event";
      readonly laneKey: string;
      readonly agentId: string;
      readonly op:
        | "upsert"
        | "append_text"
        | "append_tool_args"
        | "remove"
        | "settle"
        | "turn_active"
        | "turn_failure"
        | "unread"
        | "step"
        | "question";
      readonly row?: Omit<ReducedStreamRow, "revision">;
      readonly rowId?: string;
      readonly delta?: string;
      readonly turnActive?: boolean;
      readonly turnFailed?: boolean;
      readonly waiting?: boolean;
      readonly unread?: number;
      readonly currentStep?: string | null;
      readonly at?: number;
    }
  | {
      readonly type: "read_reply";
      readonly laneKey: string;
      readonly agentId: string;
      readonly command:
        | "nexus.observe_tail"
        | "nexus.session_transcript"
        | "nexus.chat_cache_read"
        | "chat_cache_read";
      readonly rows: readonly Omit<ReducedStreamRow, "revision">[];
      readonly cursor?: StreamCursor | null;
      readonly hasBefore?: boolean;
      readonly hasAfter?: boolean;
      readonly turnActive?: boolean;
      readonly turnFailed?: boolean;
      readonly laneEpoch?: number;
      readonly startedAtRev?: number;
      readonly readMetaSeq?: number;
      readonly turnReadSeq?: number;
    }
  | {
      readonly type: "set_visible";
      readonly lanes: readonly string[];
      readonly rowLimit?: number;
      readonly laneEpochs?: Readonly<Record<string, number>>;
    }
  | {
      readonly type: "frame_ack";
      readonly seq: number;
    };

export type ChatPatchChunk = {
  readonly laneKey: string;
  readonly rev: number;
  readonly laneEpoch?: number;
  readonly upserts: readonly ReducedStreamRow[];
  readonly textChunks?: readonly TextChunk[];
  readonly metadataUpdates?: readonly RowMetadataPatch[];
  readonly removedIds: readonly string[];
  readonly orderIds?: readonly string[];
  readonly hasBefore?: boolean;
  readonly hasAfter?: boolean;
  readonly cursor?: StreamCursor | null;
  readonly turnActive?: boolean;
  readonly turnFailed?: boolean;
  readonly partial?: boolean;
  readonly immediate?: boolean;
};

export type EmittedPatchBatch = {
  readonly seq: number;
  readonly authorityEpoch?: number;
  readonly clientEpoch?: number;
  readonly rail: readonly RailSummary[];
  readonly chats: readonly ChatPatchChunk[];
  readonly hasMore: boolean;
};

type PartialProgress = {
  offset: number;
  revision: number;
  sentText: string;
};

type LaneRecord = {
  laneKey: string;
  agentId: string;
  rows: Map<string, ReducedStreamRow>;
  rowOrder: string[];
  rev: number;
  openEpoch: number;
  clientLaneEpoch: number;
  turnActive: boolean;
  turnFailed: boolean;
  turnSeq: number;
  appliedTurnSeq: number;
  lastPublishedTurnActive: boolean;
  lastPublishedTurnFailed: boolean;
  waiting: boolean;
  unread: number;
  currentStep: string | null;
  stepById: Map<string, { when: number; text: string | null }>;
  inputAtById: Map<string, number>;
  toolArgsById: Map<string, { name: string; args: string; when: number }>;
  cursor: StreamCursor | null;
  hasBefore: boolean;
  hasAfter: boolean;
  readMetaSeq: number;
  appliedReadMetaSeq: number;
  metaDirty: boolean;
  dirtyRowIds: Set<string>;
  dirtyMetaIds: Set<string>;
  removedRowIds: Set<string>;
  publishedRowIds: Set<string>;
  removedRevisions: Map<string, number>;
  minValidReadRev: number;
  orderDirty: boolean;
  immediateDirty: boolean;
  lastPublishedRail: RailSummary | null;
  partialRowOffsets: Map<string, PartialProgress>;
};

export type StreamAuthority = {
  readonly gateway: string | null;
  readonly sourceGeneration: string | null;
  readonly viewer: string | null;
  readonly awaitingProof: boolean;
};

export type LiveStreamReducerState = {
  lanes: Map<string, LaneRecord>;
  visibleLanes: Set<string>;
  clientLaneEpochs: Map<string, number>;
  visibleRowLimit: number;
  maxPatchRows: number;
  maxTextChunkChars: number;
  dirtyRailLanes: Set<string>;
  dirtyChatLanes: Set<string>;
  immediatePending: boolean;
  awaitingFrameAck: boolean;
  lastFlowingEmitAt: number;
  seq: number;
  lastAckedSeq: number;
  authority: StreamAuthority;
  fencedGenerations: Set<string>;
  authorityEpoch: number;
  clientEpoch: number;
  stats: {
    eventsIn: number;
    batchesOut: number;
    railPatchesOut: number;
    chatPatchesOut: number;
    closedLaneEventsDropped: number;
    coalescedWhileAwaitingAck: number;
  };
};

export function createLiveStreamState(opts?: {
  visibleRowLimit?: number;
  maxPatchRows?: number;
  maxTextChunkChars?: number;
}): LiveStreamReducerState {
  return {
    lanes: new Map(),
    visibleLanes: new Set(),
    clientLaneEpochs: new Map(),
    visibleRowLimit: Math.max(1, opts?.visibleRowLimit ?? DEFAULT_VISIBLE_ROW_LIMIT),
    maxPatchRows: Math.max(1, opts?.maxPatchRows ?? DEFAULT_MAX_PATCH_ROWS),
    maxTextChunkChars: Math.max(128, opts?.maxTextChunkChars ?? DEFAULT_MAX_TEXT_CHUNK_CHARS),
    dirtyRailLanes: new Set(),
    dirtyChatLanes: new Set(),
    immediatePending: false,
    awaitingFrameAck: false,
    lastFlowingEmitAt: -Infinity,
    seq: 0,
    lastAckedSeq: 0,
    authority: {
      gateway: null,
      sourceGeneration: null,
      viewer: null,
      awaitingProof: false,
    },
    fencedGenerations: new Set(),
    authorityEpoch: 0,
    clientEpoch: 0,
    stats: {
      eventsIn: 0,
      batchesOut: 0,
      railPatchesOut: 0,
      chatPatchesOut: 0,
      closedLaneEventsDropped: 0,
      coalescedWhileAwaitingAck: 0,
    },
  };
}

function getOrCreateLane(state: LiveStreamReducerState, laneKey: string, agentId: string): LaneRecord {
  let lane = state.lanes.get(laneKey);
  if (!lane) {
    lane = {
      laneKey,
      agentId,
      rows: new Map(),
      rowOrder: [],
      rev: 0,
      openEpoch: 0,
      clientLaneEpoch: state.clientLaneEpochs.get(laneKey) ?? 0,
      turnActive: false,
      turnFailed: false,
      turnSeq: 0,
      appliedTurnSeq: 0,
      lastPublishedTurnActive: false,
      lastPublishedTurnFailed: false,
      waiting: false,
      unread: 0,
      currentStep: null,
      stepById: new Map(),
      inputAtById: new Map(),
      toolArgsById: new Map(),
      cursor: null,
      hasBefore: false,
      hasAfter: false,
      readMetaSeq: 0,
      appliedReadMetaSeq: 0,
      metaDirty: false,
      dirtyRowIds: new Set(),
      dirtyMetaIds: new Set(),
      removedRowIds: new Set(),
      publishedRowIds: new Set(),
      removedRevisions: new Map(),
      minValidReadRev: 0,
      orderDirty: false,
      immediateDirty: false,
      lastPublishedRail: null,
      partialRowOffsets: new Map(),
    };
    state.lanes.set(laneKey, lane);
  } else if (agentId && !lane.agentId) {
    lane.agentId = agentId;
  }
  return lane;
}

function buildRailSummary(lane: LaneRecord): RailSummary {
  return {
    agentId: lane.agentId,
    laneKey: lane.laneKey,
    working: lane.turnActive,
    waiting: lane.waiting,
    turnFailed: lane.turnFailed,
    unread: lane.unread,
    currentStep: lane.currentStep,
  };
}

function railEqual(a: RailSummary | null, b: RailSummary): boolean {
  return Boolean(
    a &&
      a.agentId === b.agentId &&
      a.laneKey === b.laneKey &&
      a.working === b.working &&
      a.waiting === b.waiting &&
      a.turnFailed === b.turnFailed &&
      a.unread === b.unread &&
      a.currentStep === b.currentStep,
  );
}

/**
 * Total ordering key for transcript rows:
 * - Partition by helperId (main stream "" stays isolated from helper streams starting at 1_000_000_000).
 * - Legacy unnumbered rows (stepNumber === null | undefined, !optimistic) sort before numbered rows.
 * - Optimistic local rows (optimistic === true, no stepNumber yet) sort at the end after numbered rows.
 * - Ties break strictly on stepId, then row id (deterministic total order).
 */
export function compareReducedRows(a: ReducedStreamRow, b: ReducedStreamRow): number {
  const ha = a.helperId ?? "";
  const hb = b.helperId ?? "";
  if (ha !== hb) return ha < hb ? -1 : 1;

  const rankOf = (r: ReducedStreamRow) =>
    r.optimistic && r.stepNumber == null ? 2 : r.stepNumber != null ? 1 : 0;
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra !== rb) return ra - rb;

  if (ra === 1 && a.stepNumber !== b.stepNumber) {
    return (a.stepNumber ?? 0) - (b.stepNumber ?? 0);
  }
  if (ra === 0 && a.when !== b.when) {
    return a.when - b.when;
  }
  const sa = a.stepId ?? "";
  const sb = b.stepId ?? "";
  if (sa !== sb) return sa < sb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function markRailIfChanged(state: LiveStreamReducerState, lane: LaneRecord): void {
  const next = buildRailSummary(lane);
  if (!railEqual(lane.lastPublishedRail, next)) {
    state.dirtyRailLanes.add(lane.laneKey);
  } else {
    state.dirtyRailLanes.delete(lane.laneKey);
  }
}

function markVisibleChatDirty(
  state: LiveStreamReducerState,
  lane: LaneRecord,
  rowId: string | null,
  immediate: boolean,
): void {
  if (!state.visibleLanes.has(lane.laneKey)) {
    state.stats.closedLaneEventsDropped += 1;
    return;
  }
  if (rowId) lane.dirtyRowIds.add(rowId);
  if (immediate) {
    lane.immediateDirty = true;
    state.immediatePending = true;
  }
  if (state.awaitingFrameAck) {
    state.stats.coalescedWhileAwaitingAck += 1;
  }
  state.dirtyChatLanes.add(lane.laneKey);
}

export type NormalizedReadReply = {
  readonly rows: Array<Omit<ReducedStreamRow, "revision">>;
  readonly cursor?: StreamCursor | null;
  readonly hasBefore?: boolean;
  readonly hasAfter?: boolean;
  readonly turnActive?: boolean;
  readonly turnFailed?: boolean;
};

function normalizeStreamCursor(raw: unknown): StreamCursor | null | undefined {
  if (raw === null) return null;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.row_id === "string" && obj.row_id.length > 0) {
      if (typeof obj.seq === "number" && Number.isFinite(obj.seq)) {
        return { row_id: obj.row_id, seq: obj.seq };
      }
      if (obj.seq === null) {
        return { row_id: obj.row_id, seq: null };
      }
      return { row_id: obj.row_id };
    }
  }
  return undefined;
}

function streamCursorsEqual(a: StreamCursor | null, b: StreamCursor | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.row_id === b.row_id && (a.seq ?? null) === (b.seq ?? null);
}

/**
 * Reserve monotonic issue-order sequence numbers for a read on `laneKey`.
 * Separate from live row revisions so concurrent reads A/B never race each other.
 */
export function beginLaneRead(
  state: LiveStreamReducerState,
  laneKey: string,
  agentId: string,
): { laneEpoch: number; startedAtRev: number; readMetaSeq: number; turnReadSeq: number } {
  const lane = getOrCreateLane(state, laneKey, agentId);
  lane.readMetaSeq += 1;
  lane.turnSeq += 1;
  return {
    laneEpoch: lane.openEpoch,
    startedAtRev: lane.rev,
    readMetaSeq: lane.readMetaSeq,
    turnReadSeq: lane.turnSeq,
  };
}

/**
 * Normalize rows and pagination/turn metadata from real wire shapes:
 * - explicit adapter (`{ rows }`)
 * - `nexus.observe_tail` (`{ events, turnActive, turnError?, sourceGeneration? }`)
 * - `nexus.session_transcript` (`{ events, has_before, has_after, cursors: { before, after } }`)
 * - `nexus.chat_cache_read` (`{ messages, has_before? }`)
 */
export function normalizeReadReply(
  value: unknown,
  command?:
    | "nexus.observe_tail"
    | "nexus.session_transcript"
    | "nexus.chat_cache_read"
    | "chat_cache_read",
): NormalizedReadReply {
  if (!value || typeof value !== "object") return { rows: [] };
  const obj = value as Record<string, unknown>;
  const rows = normalizeReadReplyRows(value);
  const cursors =
    obj.cursors && typeof obj.cursors === "object" && !Array.isArray(obj.cursors)
      ? (obj.cursors as Record<string, unknown>)
      : null;
  const hasBefore =
    typeof obj.has_before === "boolean"
      ? obj.has_before
      : typeof obj.hasBefore === "boolean"
        ? obj.hasBefore
        : undefined;
  const hasAfter =
    typeof obj.has_after === "boolean"
      ? obj.has_after
      : typeof obj.hasAfter === "boolean"
        ? obj.hasAfter
        : undefined;
  const explicitCursor = normalizeStreamCursor(obj.cursor);
  const cursor =
    explicitCursor !== undefined
      ? explicitCursor
      : cursors
        ? normalizeStreamCursor(cursors.before)
        : undefined;
  const turnActive = typeof obj.turnActive === "boolean" ? obj.turnActive : undefined;
  let turnFailed: boolean | undefined;
  if (typeof obj.turnFailed === "boolean") {
    turnFailed = obj.turnFailed;
  } else if (typeof obj.turnError === "string") {
    turnFailed = true;
  } else if (obj.turnError === null) {
    turnFailed = false;
  } else if (command === "nexus.observe_tail" && typeof obj.turnActive === "boolean") {
    // NexusObserveTailResult omits turnError when no failure is latched.
    turnFailed = false;
  }
  return {
    rows,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(hasBefore !== undefined ? { hasBefore } : {}),
    ...(hasAfter !== undefined ? { hasAfter } : {}),
    ...(turnActive !== undefined ? { turnActive } : {}),
    ...(turnFailed !== undefined ? { turnFailed } : {}),
  };
}

/**
 * Extract normalized rows from real wire shapes returned by:
 * - explicit adapter (`{ rows }`)
 * - `nexus.observe_tail` / `nexus.session_transcript` (`{ events }`, `NexusStreamRow[]`)
 * - `chat_cache_read` (`{ messages }`, `NexusConversationRow[]` with key/body/mine)
 */
export function normalizeReadReplyRows(value: unknown): Array<Omit<ReducedStreamRow, "revision">> {
  if (!value || typeof value !== "object") return [];
  const obj = value as { rows?: unknown; events?: unknown; messages?: unknown };
  const rawList = Array.isArray(obj.rows)
    ? obj.rows
    : Array.isArray(obj.events)
      ? obj.events
      : Array.isArray(obj.messages)
        ? obj.messages
        : [];
  const out: Array<Omit<ReducedStreamRow, "revision">> = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const occurrenceId = typeof r.occurrenceId === "string" && r.occurrenceId ? r.occurrenceId : undefined;
    const id =
      typeof r.id === "string" && r.id
        ? r.id
        : typeof r.key === "string" && r.key
          ? r.key
          : occurrenceId
            ? occurrenceId
            : typeof r.messageId === "string"
              ? r.messageId
              : "";
    if (!id) continue;
    const role =
      typeof r.role === "string" && r.role
        ? r.role
        : typeof r.mine === "boolean"
          ? r.mine
            ? "user"
            : "assistant"
          : "assistant";
    const text =
      typeof r.text === "string"
        ? r.text
        : typeof r.body === "string"
          ? r.body
          : typeof r.content === "string"
            ? r.content
            : "";
    const toolObj = r.tool && typeof r.tool === "object" ? (r.tool as Record<string, unknown>) : null;
    const toolName =
      typeof r.tool === "string"
        ? r.tool
        : toolObj && typeof toolObj.name === "string"
          ? toolObj.name
          : undefined;
    const status =
      typeof r.status === "string"
        ? r.status
        : toolObj && typeof toolObj.status === "string"
          ? toolObj.status
          : undefined;
    const helperId =
      typeof r.helperId === "string"
        ? r.helperId
        : typeof r.bridgeHelperId === "string"
          ? r.bridgeHelperId
          : undefined;
    const turnId =
      typeof r.turnId === "string"
        ? r.turnId
        : typeof r.bridgeTurnId === "string"
          ? r.bridgeTurnId
          : undefined;
    const stepId =
      typeof r.stepId === "string"
        ? r.stepId
        : typeof r.bridgeStepId === "string"
          ? r.bridgeStepId
          : undefined;
    out.push({
      id,
      ...(occurrenceId ? { occurrenceId } : {}),
      role,
      text,
      when: typeof r.when === "number" && Number.isFinite(r.when) ? r.when : 0,
      ...(helperId ? { helperId } : {}),
      ...(typeof r.parentTurnId === "string" ? { parentTurnId: r.parentTurnId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(r.stepNumber === null || typeof r.stepNumber === "number" ? { stepNumber: r.stepNumber } : {}),
      ...(stepId ? { stepId } : {}),
      ...(toolName ? { tool: toolName } : {}),
      ...(status ? { status } : {}),
      ...(typeof r.settled === "boolean" ? { settled: r.settled } : {}),
      ...(typeof r.optimistic === "boolean" ? { optimistic: r.optimistic } : {}),
    });
  }
  return out;
}

/**
 * Pure patch applier for UI/test reconstruction of bounded chunked rows.
 */
export function applyChatPatchToRows(
  rows: Map<string, ReducedStreamRow>,
  patch: ChatPatchChunk,
): void {
  for (const id of patch.removedIds) {
    rows.delete(id);
  }
  for (const row of patch.upserts) {
    rows.set(row.id, row);
  }
  if (patch.metadataUpdates) {
    for (const meta of patch.metadataUpdates) {
      const existing = rows.get(meta.id);
      if (!existing) continue;
      // Metadata patches are complete snapshots so omitted optional fields are cleared.
      rows.set(meta.id, { ...meta, text: existing.text });
    }
  }
  if (patch.textChunks) {
    for (const chunk of patch.textChunks) {
      const existing = rows.get(chunk.rowId);
      if (!existing) {
        if (chunk.offset === 0) {
          rows.set(chunk.rowId, {
            id: chunk.rowId,
            role: "assistant",
            text: chunk.text,
            when: 0,
            revision: chunk.revision,
          });
        }
        continue;
      }
      const nextText =
        chunk.offset === 0
          ? chunk.text
          : existing.text.slice(0, chunk.offset) + chunk.text;
      rows.set(chunk.rowId, { ...existing, text: nextText, revision: chunk.revision });
    }
  }
}

function recomputeLaneOrder(lane: LaneRecord, visibleRowLimit: number): void {
  const sorted = [...lane.rows.values()].sort(compareReducedRows);
  const bounded = sorted.length > visibleRowLimit ? sorted.slice(-visibleRowLimit) : sorted;
  const kept = new Set(bounded.map((r) => r.id));
  // Enforce visible window on retained rows; emit removals only for rows already published to the UI.
  if (lane.rows.size > kept.size) {
    for (const id of [...lane.rows.keys()]) {
      if (!kept.has(id)) {
        lane.rows.delete(id);
        lane.dirtyRowIds.delete(id);
        lane.dirtyMetaIds.delete(id);
        lane.partialRowOffsets.delete(id);
        if (lane.publishedRowIds.has(id)) {
          lane.removedRowIds.add(id);
        }
      }
    }
  }
  const nextIds = bounded.map((r) => r.id);
  const changed =
    nextIds.length !== lane.rowOrder.length ||
    nextIds.some((id, idx) => id !== lane.rowOrder[idx]);
  if (changed) {
    lane.rowOrder = nextIds;
    lane.orderDirty = true;
  }
}

function upsertRow(
  state: LiveStreamReducerState,
  lane: LaneRecord,
  input: Omit<ReducedStreamRow, "revision">,
  forceImmediate: boolean,
  minRevisionGuard?: number,
): void {
  if (!state.visibleLanes.has(lane.laneKey)) {
    state.stats.closedLaneEventsDropped += 1;
    return;
  }
  // Never let a delayed read resurrect a row removed after the read started.
  if (minRevisionGuard !== undefined) {
    const removedAtRev = lane.removedRevisions.get(input.id);
    if (removedAtRev !== undefined && removedAtRev > minRevisionGuard) {
      return;
    }
  }
  const existing = lane.rows.get(input.id);
  // Never let a delayed read overwrite a row that received a newer live mutation.
  if (existing && minRevisionGuard !== undefined && existing.revision > minRevisionGuard) {
    return;
  }
  const role = (input.role ?? "").trim().toLowerCase();
  const isUser = role === "user";
  const isFirstWord = !existing || (existing.text.length === 0 && input.text.length > 0);

  if (
    existing &&
    existing.occurrenceId === input.occurrenceId &&
    existing.role === input.role &&
    existing.text === input.text &&
    existing.helperId === input.helperId &&
    existing.parentTurnId === input.parentTurnId &&
    existing.turnId === input.turnId &&
    existing.stepNumber === input.stepNumber &&
    existing.stepId === input.stepId &&
    existing.when === input.when &&
    existing.tool === input.tool &&
    existing.status === input.status &&
    existing.settled === input.settled &&
    existing.optimistic === input.optimistic
  ) {
    return;
  }

  lane.rev += 1;
  const next: ReducedStreamRow = { ...input, revision: lane.rev };
  lane.rows.set(input.id, next);
  lane.removedRowIds.delete(input.id);
  lane.removedRevisions.delete(input.id);
  const metadataChanged =
    Boolean(existing) &&
    (existing!.occurrenceId !== next.occurrenceId ||
      existing!.role !== next.role ||
      existing!.helperId !== next.helperId ||
      existing!.parentTurnId !== next.parentTurnId ||
      existing!.turnId !== next.turnId ||
      existing!.stepNumber !== next.stepNumber ||
      existing!.stepId !== next.stepId ||
      existing!.when !== next.when ||
      existing!.tool !== next.tool ||
      existing!.status !== next.status ||
      existing!.settled !== next.settled ||
      existing!.optimistic !== next.optimistic);
  if (metadataChanged) {
    if (lane.partialRowOffsets.has(input.id)) {
      // Preserve already-delivered text while emitting updated metadata separately.
      lane.dirtyMetaIds.add(input.id);
    } else {
      lane.partialRowOffsets.delete(input.id);
    }
  }

  // Re-sort whenever any ordering key changes.
  const orderKeyChanged =
    !existing ||
    existing.helperId !== next.helperId ||
    existing.stepNumber !== next.stepNumber ||
    existing.stepId !== next.stepId ||
    existing.optimistic !== next.optimistic ||
    existing.when !== next.when;
  if (orderKeyChanged && state.visibleLanes.has(lane.laneKey)) {
    recomputeLaneOrder(lane, state.visibleRowLimit);
  }

  // Only keep the row dirty if it survived the visible window bound.
  if (lane.rows.has(input.id)) {
    markVisibleChatDirty(state, lane, input.id, forceImmediate || isUser || isFirstWord);
  }
}

export function applyLiveStreamEvent(state: LiveStreamReducerState, input: RawStreamInput): void {
  state.stats.eventsIn += 1;

  if (input.type === "frame_ack") {
    if (input.seq >= state.lastAckedSeq) {
      state.lastAckedSeq = input.seq;
      if (input.seq >= state.seq) {
        state.awaitingFrameAck = false;
      }
    }
    return;
  }

  if (input.type === "set_visible") {
    const prevLimit = state.visibleRowLimit;
    if (typeof input.rowLimit === "number" && input.rowLimit > 0) {
      state.visibleRowLimit = Math.floor(input.rowLimit);
    }
    const nextVisible = new Set(input.lanes);
    for (const laneKey of nextVisible) {
      const requestedEpoch = input.laneEpochs?.[laneKey];
      if (typeof requestedEpoch === "number") {
        const prevEpoch = state.clientLaneEpochs.get(laneKey) ?? 0;
        if (requestedEpoch > prevEpoch) {
          state.clientLaneEpochs.set(laneKey, requestedEpoch);
        }
      }
      if (!state.visibleLanes.has(laneKey)) {
        const lane = getOrCreateLane(state, laneKey, "");
        lane.openEpoch += 1;
        const retainedEpoch = state.clientLaneEpochs.get(laneKey) ?? 0;
        if (retainedEpoch > lane.clientLaneEpoch) {
          lane.clientLaneEpoch = retainedEpoch;
        }
        recomputeLaneOrder(lane, state.visibleRowLimit);
        for (const id of lane.rowOrder) lane.dirtyRowIds.add(id);
        if (lane.rowOrder.length > 0 || lane.turnActive || lane.turnFailed) {
          lane.orderDirty = lane.rowOrder.length > 0;
          lane.immediateDirty = true;
          state.dirtyChatLanes.add(laneKey);
          state.immediatePending = true;
        }
      } else {
        const lane = state.lanes.get(laneKey);
        const retainedEpoch = state.clientLaneEpochs.get(laneKey) ?? 0;
        if (lane && retainedEpoch > lane.clientLaneEpoch) {
          lane.clientLaneEpoch = retainedEpoch;
        }
        if (lane && state.visibleRowLimit < prevLimit) {
          recomputeLaneOrder(lane, state.visibleRowLimit);
          if (lane.orderDirty || lane.removedRowIds.size > 0) {
            lane.immediateDirty = true;
            state.dirtyChatLanes.add(laneKey);
            state.immediatePending = true;
          }
        }
      }
    }
    for (const oldKey of state.visibleLanes) {
      if (!nextVisible.has(oldKey)) {
        state.dirtyChatLanes.delete(oldKey);
        state.clientLaneEpochs.delete(oldKey);
        const lane = state.lanes.get(oldKey);
        if (lane) {
          lane.openEpoch += 1;
          lane.rows.clear();
          lane.rowOrder = [];
          lane.partialRowOffsets.clear();
          lane.dirtyRowIds.clear();
          lane.dirtyMetaIds.clear();
          lane.removedRowIds.clear();
          lane.publishedRowIds.clear();
          lane.removedRevisions.clear();
          lane.minValidReadRev = 0;
          lane.orderDirty = false;
          lane.metaDirty = false;
          lane.immediateDirty = false;
          lane.hasBefore = false;
          lane.hasAfter = false;
          lane.cursor = null;
          lane.lastPublishedTurnActive = false;
          lane.lastPublishedTurnFailed = false;
        }
      }
    }
    state.visibleLanes = nextVisible;
    return;
  }

  if (input.type === "read_reply") {
    const lane = getOrCreateLane(state, input.laneKey, input.agentId);
    // Drop delayed replies for closed or reopened lanes.
    if (!state.visibleLanes.has(lane.laneKey)) {
      state.stats.closedLaneEventsDropped += 1;
      return;
    }
    if (input.laneEpoch !== undefined && input.laneEpoch !== lane.openEpoch) {
      state.stats.closedLaneEventsDropped += 1;
      return;
    }
    if (input.startedAtRev !== undefined && input.startedAtRev < lane.minValidReadRev) {
      state.stats.closedLaneEventsDropped += 1;
      return;
    }
    const hasReadMetaFields =
      input.cursor !== undefined ||
      typeof input.hasBefore === "boolean" ||
      typeof input.hasAfter === "boolean";
    const canApplyReadMeta =
      hasReadMetaFields &&
      (input.readMetaSeq !== undefined
        ? input.readMetaSeq >= lane.appliedReadMetaSeq
        : input.startedAtRev === undefined || input.startedAtRev >= lane.appliedReadMetaSeq);
    let readMetaChanged = false;
    if (canApplyReadMeta) {
      if (input.readMetaSeq !== undefined) {
        lane.appliedReadMetaSeq = Math.max(lane.appliedReadMetaSeq, input.readMetaSeq);
      }
      if (input.cursor !== undefined && !streamCursorsEqual(lane.cursor, input.cursor)) {
        lane.cursor = input.cursor;
        readMetaChanged = true;
      }
      if (typeof input.hasBefore === "boolean" && lane.hasBefore !== input.hasBefore) {
        lane.hasBefore = input.hasBefore;
        readMetaChanged = true;
      }
      if (typeof input.hasAfter === "boolean" && lane.hasAfter !== input.hasAfter) {
        lane.hasAfter = input.hasAfter;
        readMetaChanged = true;
      }
    }
    if (readMetaChanged) {
      lane.rev += 1;
    }
    // Never let a delayed read overwrite newer live turnActive/turnFailed evidence,
    // including identical live confirmations (settle / turn_active(false) / failure clear).
    const hasTurnFields =
      typeof input.turnActive === "boolean" || typeof input.turnFailed === "boolean";
    const canApplyTurnState =
      hasTurnFields &&
      (input.turnReadSeq !== undefined
        ? input.turnReadSeq >= lane.appliedTurnSeq
        : input.startedAtRev === undefined || input.startedAtRev >= lane.appliedTurnSeq);
    let turnChanged = false;
    if (canApplyTurnState) {
      if (input.turnReadSeq !== undefined) {
        lane.appliedTurnSeq = Math.max(lane.appliedTurnSeq, input.turnReadSeq);
      }
      if (typeof input.turnActive === "boolean" && lane.turnActive !== input.turnActive) {
        lane.turnActive = input.turnActive;
        turnChanged = true;
      }
      if (typeof input.turnFailed === "boolean" && lane.turnFailed !== input.turnFailed) {
        lane.turnFailed = input.turnFailed;
        turnChanged = true;
      }
    }
    if (turnChanged) {
      lane.rev += 1;
      markRailIfChanged(state, lane);
    }
    if (readMetaChanged || turnChanged) {
      lane.metaDirty = true;
      markVisibleChatDirty(state, lane, null, turnChanged);
    }
    for (const row of input.rows) {
      upsertRow(state, lane, row, false, input.startedAtRev);
    }
    recomputeLaneOrder(lane, state.visibleRowLimit);
    return;
  }

  const lane = getOrCreateLane(state, input.laneKey, input.agentId);
  switch (input.op) {
    case "upsert":
      if (input.row) {
        trackLaneStepFromRow(state, lane, input.row);
        upsertRow(state, lane, input.row, false);
      }
      break;
    case "append_text": {
      if (!input.rowId || !input.delta) return;
      if (!state.visibleLanes.has(lane.laneKey)) {
        state.stats.closedLaneEventsDropped += 1;
        return;
      }
      const existing = lane.rows.get(input.rowId);
      const isFirst = !existing || existing.text.length === 0;
      lane.rev += 1;
      const next: ReducedStreamRow = existing
        ? { ...existing, text: existing.text + input.delta, revision: lane.rev }
        : {
            id: input.rowId,
            role: "assistant",
            text: input.delta,
            when: input.at ?? 0,
            revision: lane.rev,
          };
      lane.rows.set(next.id, next);
      lane.removedRowIds.delete(next.id);
      lane.removedRevisions.delete(next.id);
      if (!existing && state.visibleLanes.has(lane.laneKey)) {
        recomputeLaneOrder(lane, state.visibleRowLimit);
      }
      if (lane.rows.has(next.id)) {
        markVisibleChatDirty(state, lane, next.id, isFirst);
      }
      break;
    }
    case "append_tool_args": {
      if (!input.rowId || !input.delta) return;
      appendLaneToolArgs(state, lane, input.rowId, input.delta);
      break;
    }
    case "remove": {
      if (!input.rowId) return;
      removeLaneStepEntry(state, lane, input.rowId);
      // Closed lanes track no removal history because openEpoch invalidates prior reads.
      if (!state.visibleLanes.has(lane.laneKey)) {
        state.stats.closedLaneEventsDropped += 1;
        return;
      }
      // Record deletions even for non-resident IDs so delayed reads cannot resurrect them.
      lane.rev += 1;
      lane.removedRevisions.set(input.rowId, lane.rev);
      if (lane.removedRevisions.size > Math.max(state.visibleRowLimit * 2, 256)) {
        const oldest = lane.removedRevisions.entries().next().value;
        if (oldest !== undefined) {
          lane.removedRevisions.delete(oldest[0]);
          lane.minValidReadRev = Math.max(lane.minValidReadRev, oldest[1]);
        }
      }
      lane.dirtyRowIds.delete(input.rowId);
      lane.dirtyMetaIds.delete(input.rowId);
      lane.partialRowOffsets.delete(input.rowId);
      if (lane.rows.delete(input.rowId)) {
        if (lane.publishedRowIds.has(input.rowId)) {
          lane.removedRowIds.add(input.rowId);
        }
        recomputeLaneOrder(lane, state.visibleRowLimit);
        markVisibleChatDirty(state, lane, null, true);
      }
      break;
    }
    case "settle": {
      if (input.rowId) {
        const existing = lane.rows.get(input.rowId);
        if (existing && !existing.settled) {
          lane.rev += 1;
          lane.rows.set(input.rowId, { ...existing, settled: true, revision: lane.rev });
          if (lane.partialRowOffsets.has(input.rowId)) {
            // Keep already-delivered text intact; emit settled:true via metadataUpdates.
            lane.dirtyMetaIds.add(input.rowId);
            markVisibleChatDirty(state, lane, null, true);
          } else {
            markVisibleChatDirty(state, lane, input.rowId, true);
          }
        }
      }
      // Always advance turn evidence fence even when turnActive was already false.
      lane.turnSeq += 1;
      lane.appliedTurnSeq = lane.turnSeq;
      if (lane.turnActive) {
        lane.turnActive = false;
        lane.rev += 1;
        lane.metaDirty = true;
        markRailIfChanged(state, lane);
        markVisibleChatDirty(state, lane, null, true);
      }
      break;
    }
    case "turn_active": {
      const active = Boolean(input.turnActive);
      // Fence stale in-flight reads even when the live event confirms the same value.
      lane.turnSeq += 1;
      lane.appliedTurnSeq = lane.turnSeq;
      if (lane.turnActive !== active) {
        lane.turnActive = active;
        if (active) lane.turnFailed = false;
        lane.rev += 1;
        lane.metaDirty = true;
        markRailIfChanged(state, lane);
        markVisibleChatDirty(state, lane, null, !active);
      }
      break;
    }
    case "turn_failure": {
      const failed = Boolean(input.turnFailed);
      // Fence stale in-flight reads even when clearing an already-false failure.
      lane.turnSeq += 1;
      lane.appliedTurnSeq = lane.turnSeq;
      if (lane.turnFailed !== failed || (failed && lane.turnActive)) {
        lane.turnFailed = failed;
        if (failed) lane.turnActive = false;
        lane.rev += 1;
        lane.metaDirty = true;
        markRailIfChanged(state, lane);
        markVisibleChatDirty(state, lane, null, true);
      }
      break;
    }
    case "question": {
      const waiting = Boolean(input.waiting);
      if (lane.waiting !== waiting) {
        lane.waiting = waiting;
        markRailIfChanged(state, lane);
        markVisibleChatDirty(state, lane, null, true);
      }
      break;
    }
    case "unread": {
      const unread = Math.max(0, input.unread ?? 0);
      if (lane.unread !== unread) {
        lane.unread = unread;
        markRailIfChanged(state, lane);
      }
      break;
    }
    case "step": {
      const step = input.currentStep ?? null;
      if (lane.currentStep !== step) {
        lane.currentStep = step;
        markRailIfChanged(state, lane);
      }
      break;
    }
  }
}

/**
 * Emit the next bounded batch of rail & visible-chat patches.
 * - Never lets an urgent lane flush unrelated flowing chat lanes before frame_ack.
 * - Rate-limits flowing text to ~20/s (50 ms interval).
 * - Sends bounded non-cumulative textChunks with explicit offset/revision.
 */
export function flushLiveStreamPatches(
  state: LiveStreamReducerState,
  nowMs: number,
): EmittedPatchBatch | null {
  const hasRail = state.dirtyRailLanes.size > 0;
  const hasChat = state.dirtyChatLanes.size > 0;
  if (!hasRail && !hasChat) return null;

  const allowFlowingChats =
    !state.awaitingFrameAck &&
    nowMs - state.lastFlowingEmitAt >= FLOWING_TEXT_PATCH_INTERVAL_MS;

  const rail: RailSummary[] = [];
  if (hasRail) {
    for (const laneKey of [...state.dirtyRailLanes]) {
      const lane = state.lanes.get(laneKey);
      if (state.awaitingFrameAck && !lane?.immediateDirty) continue;
      state.dirtyRailLanes.delete(laneKey);
      if (!lane) continue;
      const summary = buildRailSummary(lane);
      if (!railEqual(lane.lastPublishedRail, summary)) {
        lane.lastPublishedRail = summary;
        rail.push(summary);
      }
    }
  }

  const chats: ChatPatchChunk[] = [];
  let rowBudget = state.maxPatchRows;
  let hasMore = false;

  for (const laneKey of [...state.dirtyChatLanes]) {
    if (!state.visibleLanes.has(laneKey)) {
      state.dirtyChatLanes.delete(laneKey);
      continue;
    }
    const lane = state.lanes.get(laneKey);
    if (!lane) {
      state.dirtyChatLanes.delete(laneKey);
      continue;
    }
    // Only urgent lanes bypass awaitingFrameAck or the 50 ms flowing cadence.
    if (!lane.immediateDirty && !allowFlowingChats) {
      continue;
    }
    if (rowBudget <= 0) {
      hasMore = true;
      continue;
    }

    const upserts: ReducedStreamRow[] = [];
    const textChunks: TextChunk[] = [];
    const metadataUpdates: RowMetadataPatch[] = [];
    const removedIds: string[] = [];
    let partial = false;

    // Drain removals first so sustained upserts cannot starve pending deletions.
    for (const id of [...lane.removedRowIds]) {
      if (rowBudget <= 0) {
        partial = true;
        hasMore = true;
        break;
      }
      removedIds.push(id);
      lane.removedRowIds.delete(id);
      // Clear published membership only when the removal actually emits to the UI.
      lane.publishedRowIds.delete(id);
      rowBudget -= 1;
    }

    for (const rowId of [...lane.dirtyMetaIds]) {
      if (rowBudget <= 0) {
        partial = true;
        hasMore = true;
        break;
      }
      const row = lane.rows.get(rowId);
      lane.dirtyMetaIds.delete(rowId);
      if (!row || !lane.publishedRowIds.has(rowId)) continue;
      const { text: _text, ...meta } = row;
      void _text;
      metadataUpdates.push(meta);
      rowBudget -= 1;
    }

    for (const rowId of [...lane.dirtyRowIds]) {
      if (rowBudget <= 0) {
        partial = true;
        hasMore = true;
        break;
      }
      const row = lane.rows.get(rowId);
      if (!row) {
        lane.dirtyRowIds.delete(rowId);
        lane.partialRowOffsets.delete(rowId);
        continue;
      }
      const prev = lane.partialRowOffsets.get(rowId);
      let startOffset = 0;
      if (prev) {
        // Reuse offset when text still extends the previously sent prefix; else restart cleanly from 0.
        if (row.text.startsWith(prev.sentText)) {
          startOffset = prev.offset;
        } else {
          lane.partialRowOffsets.delete(rowId);
        }
      }
      const remaining = row.text.length - startOffset;
      if (startOffset === 0 && remaining <= state.maxTextChunkChars) {
        upserts.push(row);
        lane.publishedRowIds.add(row.id);
        lane.dirtyRowIds.delete(rowId);
        lane.partialRowOffsets.set(rowId, {
          offset: row.text.length,
          revision: row.revision,
          sentText: row.text,
        });
      } else if (startOffset === 0) {
        const end = state.maxTextChunkChars;
        const slice = row.text.slice(0, end);
        upserts.push({ ...row, text: slice });
        lane.publishedRowIds.add(row.id);
        lane.partialRowOffsets.set(rowId, {
          offset: end,
          revision: row.revision,
          sentText: slice,
        });
        partial = true;
        hasMore = true;
      } else if (remaining > 0) {
        const end = Math.min(row.text.length, startOffset + state.maxTextChunkChars);
        const slice = row.text.slice(startOffset, end);
        const done = end >= row.text.length;
        textChunks.push({
          rowId: row.id,
          revision: row.revision,
          offset: startOffset,
          totalLength: row.text.length,
          text: slice,
          done,
        });
        lane.partialRowOffsets.set(rowId, {
          offset: end,
          revision: row.revision,
          sentText: row.text.slice(0, end),
        });
        if (done) {
          lane.dirtyRowIds.delete(rowId);
        } else {
          partial = true;
          hasMore = true;
        }
      } else {
        lane.dirtyRowIds.delete(rowId);
      }
      rowBudget -= 1;
    }

    const orderIds = lane.orderDirty ? [...lane.rowOrder] : undefined;
    lane.orderDirty = false;
    const includeMeta = lane.metaDirty;
    lane.metaDirty = false;
    const turnFlagsChanged =
      lane.turnActive !== lane.lastPublishedTurnActive ||
      lane.turnFailed !== lane.lastPublishedTurnFailed;
    const immediate = lane.immediateDirty;
    lane.immediateDirty = false;

    if (
      !partial &&
      lane.dirtyRowIds.size === 0 &&
      lane.dirtyMetaIds.size === 0 &&
      lane.removedRowIds.size === 0
    ) {
      state.dirtyChatLanes.delete(laneKey);
    }

    if (
      upserts.length > 0 ||
      textChunks.length > 0 ||
      metadataUpdates.length > 0 ||
      removedIds.length > 0 ||
      orderIds ||
      includeMeta ||
      turnFlagsChanged ||
      immediate
    ) {
      lane.lastPublishedTurnActive = lane.turnActive;
      lane.lastPublishedTurnFailed = lane.turnFailed;
      chats.push({
        laneKey,
        rev: lane.rev,
        laneEpoch: lane.clientLaneEpoch,
        upserts,
        ...(textChunks.length > 0 ? { textChunks } : {}),
        ...(metadataUpdates.length > 0 ? { metadataUpdates } : {}),
        removedIds,
        ...(orderIds ? { orderIds } : {}),
        ...(includeMeta
          ? {
              hasBefore: lane.hasBefore,
              hasAfter: lane.hasAfter,
              cursor: lane.cursor,
            }
          : {}),
        turnActive: lane.turnActive,
        turnFailed: lane.turnFailed,
        ...(partial ? { partial: true } : {}),
        ...(immediate ? { immediate: true } : {}),
      });
    }
  }

  state.immediatePending = false;
  for (const laneKey of state.dirtyChatLanes) {
    if (state.lanes.get(laneKey)?.immediateDirty) {
      state.immediatePending = true;
      break;
    }
  }

  if (rail.length === 0 && chats.length === 0) return null;

  state.seq += 1;
  if (chats.length > 0) {
    state.awaitingFrameAck = true;
    state.lastFlowingEmitAt = nowMs;
  }
  state.stats.batchesOut += 1;
  state.stats.railPatchesOut += rail.length;
  state.stats.chatPatchesOut += chats.length;

  return {
    seq: state.seq,
    authorityEpoch: state.authorityEpoch,
    clientEpoch: state.clientEpoch,
    rail,
    chats,
    hasMore,
  };
}

const TIMELINE_INPUT_ROLES = new Set(["operator", "user", "human"]);
const STEP_TEXT_KEYS = ["description", "toolSummary", "toolAction", "explanation"] as const;
const MAX_TRACKED_STEP_ENTRIES = 64;
const MAX_TRACKED_TOOL_ARGS_CHARS = 4096;

function pathBasenameForStep(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function classifyToolActionForStep(name: string): "created" | "edited" | "read" | null {
  const normalized = name.trim().toLowerCase().replace(/^.*[:./]/, "");
  if (normalized === "write" || normalized === "write_file" || normalized === "create_file" || normalized === "file_manager_write") {
    return "created";
  }
  if (normalized === "edit" || normalized === "edit_file" || normalized === "multi_edit" || normalized === "multiedit" || normalized === "apply_patch" || normalized === "file_manager_edit") {
    return "edited";
  }
  if (normalized === "read" || normalized === "read_file" || normalized === "view_image" || normalized === "file_manager_read") {
    return "read";
  }
  return null;
}

function extractStepTextFromToolObject(tool: unknown): string | null {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return null;
  const obj = tool as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name : "";
  const args = typeof obj.args === "string" ? obj.args : "";
  if (!args) return null;
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(args);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  if (!parsed) return null;
  const action = classifyToolActionForStep(name);
  if (action) {
    for (const key of ["file_path", "filePath", "path"]) {
      const value = parsed[key];
      if (typeof value === "string" && value.trim()) {
        return `${action === "created" ? "Writes" : action === "edited" ? "Changes" : "Reads"} ${pathBasenameForStep(value.trim())}`;
      }
    }
  }
  for (const key of STEP_TEXT_KEYS) {
    const value = parsed[key];
    const line = typeof value === "string" ? value.trim().split("\n")[0]!.trim() : "";
    if (line) return line;
  }
  return null;
}

function recomputeLaneCurrentStep(state: LiveStreamReducerState, lane: LaneRecord): void {
  let inputAt = -Infinity;
  for (const when of lane.inputAtById.values()) {
    if (when >= inputAt) inputAt = when;
  }
  let stepAt = -Infinity;
  let step: string | null = null;
  for (const entry of lane.stepById.values()) {
    if (entry.text && entry.when >= stepAt) {
      stepAt = entry.when;
      step = entry.text;
    }
  }
  const next = stepAt >= inputAt ? step : null;
  if (lane.currentStep !== next) {
    lane.currentStep = next;
    markRailIfChanged(state, lane);
  }
}

function trackLaneStepFromRow(
  state: LiveStreamReducerState,
  lane: LaneRecord,
  row: Omit<ReducedStreamRow, "revision">,
): void {
  if (TIMELINE_INPUT_ROLES.has(row.role.toLowerCase()) && !row.tool) {
    lane.toolArgsById.delete(row.id);
    lane.stepById.delete(row.id);
    // Preserve Map insertion order when updating an existing row at equal timestamp.
    lane.inputAtById.set(row.id, row.when);
    if (lane.inputAtById.size > MAX_TRACKED_STEP_ENTRIES) {
      const oldest = lane.inputAtById.keys().next().value;
      if (oldest !== undefined) lane.inputAtById.delete(oldest);
    }
  } else if (row.tool) {
    lane.inputAtById.delete(row.id);
    if (typeof row.toolArgs === "string") {
      lane.toolArgsById.set(row.id, {
        name: row.tool,
        args: row.toolArgs.slice(0, MAX_TRACKED_TOOL_ARGS_CHARS),
        when: row.when,
      });
      if (lane.toolArgsById.size > MAX_TRACKED_STEP_ENTRIES) {
        const oldest = lane.toolArgsById.keys().next().value;
        if (oldest !== undefined) lane.toolArgsById.delete(oldest);
      }
    } else {
      // Clear stale partial args when a replacement tool row omits args.
      lane.toolArgsById.delete(row.id);
    }
    const stepText =
      typeof row.stepText === "string" && row.stepText.length > 0
        ? row.stepText
        : typeof row.toolArgs === "string"
          ? extractStepTextFromToolObject({ name: row.tool, args: row.toolArgs })
          : null;
    // Always reserve/update the row's Map slot even while args are incomplete so
    // a later completion via append_tool_args updates in place and never jumps
    // ahead of a newer equal-timestamp tool row.
    lane.stepById.set(row.id, { when: row.when, text: stepText });
    if (lane.stepById.size > MAX_TRACKED_STEP_ENTRIES) {
      const oldest = lane.stepById.keys().next().value;
      if (oldest !== undefined) lane.stepById.delete(oldest);
    }
  } else {
    lane.toolArgsById.delete(row.id);
    if (!lane.stepById.delete(row.id) && !lane.inputAtById.delete(row.id)) return;
  }
  recomputeLaneCurrentStep(state, lane);
}

function appendLaneToolArgs(
  state: LiveStreamReducerState,
  lane: LaneRecord,
  rowId: string,
  delta: string,
): void {
  const prev = lane.toolArgsById.get(rowId);
  if (!prev) return;
  if (prev.args.length >= MAX_TRACKED_TOOL_ARGS_CHARS) return;
  const nextArgs = (prev.args + delta).slice(0, MAX_TRACKED_TOOL_ARGS_CHARS);
  lane.toolArgsById.set(rowId, { ...prev, args: nextArgs });
  const stepText = extractStepTextFromToolObject({ name: prev.name, args: nextArgs });
  if (!stepText) return;
  // Preserve Map insertion order on same-ID updates for equal timestamps.
  lane.stepById.set(rowId, { when: prev.when, text: stepText });
  if (lane.stepById.size > MAX_TRACKED_STEP_ENTRIES) {
    const oldest = lane.stepById.keys().next().value;
    if (oldest !== undefined) lane.stepById.delete(oldest);
  }
  recomputeLaneCurrentStep(state, lane);
}

function removeLaneStepEntry(state: LiveStreamReducerState, lane: LaneRecord, rowId: string): void {
  lane.toolArgsById.delete(rowId);
  const removedStep = lane.stepById.delete(rowId);
  const removedInput = lane.inputAtById.delete(rowId);
  if (removedStep || removedInput) {
    recomputeLaneCurrentStep(state, lane);
  }
}

function canonicalStreamLaneKey(raw: Record<string, unknown>): string | null {
  if (typeof raw.laneKey === "string" && raw.laneKey.trim().length > 0) {
    return raw.laneKey.trim();
  }
  const gateway = typeof raw.gateway === "string" ? raw.gateway.trim() : "";
  const agentId = typeof raw.agentId === "string" ? raw.agentId.trim() : "";
  const sessionId = typeof raw.runtimeSessionId === "string" ? raw.runtimeSessionId.trim() : "";
  const node = typeof raw.node === "string" ? raw.node.trim().toLowerCase() : "";
  if (gateway && agentId && sessionId) {
    return node
      ? JSON.stringify([gateway, agentId, sessionId, node])
      : JSON.stringify([gateway, agentId, sessionId]);
  }
  if (typeof raw.session === "string" && raw.session.trim().length > 0) {
    return raw.session.trim();
  }
  return null;
}

/**
 * Pure adapter converting real `nexus:session-stream` mutation payloads into
 * zero or more `RawStreamInput` events for `applyLiveStreamEvent`.
 *
 * Returns an empty array for payloads missing identity or ops handled outside
 * the reducer (such as ephemeral `text_preview` frames).
 */
export function adaptSessionStreamMutation(payload: unknown): RawStreamInput[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const raw = payload as Record<string, unknown>;
  const op = typeof raw.op === "string" ? raw.op : "";
  if (!op || op === "text_preview") return [];
  const laneKey = canonicalStreamLaneKey(raw);
  const agentId =
    (typeof raw.agentId === "string" && raw.agentId.trim()) ||
    (typeof raw.session === "string" && raw.session.trim()) ||
    "";
  if (!laneKey || !agentId) return [];

  if (op === "upsert" && raw.row && typeof raw.row === "object") {
    const normalized = normalizeReadReplyRows({ rows: [raw.row] });
    const row = normalized[0];
    if (!row) return [];
    const rowObj = raw.row as Record<string, unknown>;
    const toolObj =
      rowObj.tool && typeof rowObj.tool === "object" && !Array.isArray(rowObj.tool)
        ? (rowObj.tool as Record<string, unknown>)
        : null;
    const rawToolArgs = toolObj && typeof toolObj.args === "string" ? toolObj.args : undefined;
    const stepText = extractStepTextFromToolObject(rowObj.tool);
    const rowWithStep = {
      ...row,
      ...(rawToolArgs !== undefined ? { toolArgs: rawToolArgs } : {}),
      ...(stepText ? { stepText } : {}),
    };
    const out: RawStreamInput[] = [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "upsert",
      row: rowWithStep,
    }];
    if (rowObj.turnFailed === true) {
      out.push({
        type: "stream_event",
        laneKey,
        agentId,
        op: "turn_failure",
        turnFailed: true,
      });
    } else if (rowObj.turnEnded === true || rowObj.settled === true) {
      out.push({
        type: "stream_event",
        laneKey,
        agentId,
        op: "turn_active",
        turnActive: false,
      });
    }
    return out;
  }
  if (op === "append_text" && typeof raw.rowId === "string" && typeof raw.delta === "string") {
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "append_text",
      rowId: raw.rowId,
      delta: raw.delta,
    }];
  }
  if (op === "append_tool_args" && typeof raw.rowId === "string" && typeof raw.delta === "string") {
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "append_tool_args",
      rowId: raw.rowId,
      delta: raw.delta,
    }];
  }
  if (op === "remove" && typeof raw.rowId === "string") {
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "remove",
      rowId: raw.rowId,
    }];
  }
  if (op === "turn_active" && typeof raw.turnActive === "boolean") {
    const out: RawStreamInput[] = [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "turn_active",
      turnActive: raw.turnActive,
    }];
    if (raw.turnFailed === true || typeof raw.turnError === "string") {
      out.push({
        type: "stream_event",
        laneKey,
        agentId,
        op: "turn_failure",
        turnFailed: true,
      });
    } else if (raw.turnFailed === false || raw.turnError === null) {
      out.push({
        type: "stream_event",
        laneKey,
        agentId,
        op: "turn_failure",
        turnFailed: false,
      });
    }
    return out;
  }
  if (op === "turn_failure") {
    // observe.py emits `turnError: null` to clear a failure, and a string
    // (including "") when a turn failed. Never treat `null` as a failure.
    const failed =
      typeof raw.turnFailed === "boolean"
        ? raw.turnFailed
        : typeof raw.turnError === "string";
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "turn_failure",
      turnFailed: failed,
    }];
  }
  if (op === "settle" && typeof raw.rowId === "string") {
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "settle",
      rowId: raw.rowId,
    }];
  }
  if (op === "question") {
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "question",
      waiting: raw.waiting !== false,
    }];
  }
  if (op === "step") {
    return [{
      type: "stream_event",
      laneKey,
      agentId,
      op: "step",
      currentStep: typeof raw.currentStep === "string" ? raw.currentStep : null,
    }];
  }
  return [];
}

const MAX_FENCED_GENERATIONS = 64;

/**
 * Update the worker's admitted gateway/generation/viewer authority.
 *
 * When gateway, sourceGeneration, or viewer changes, fences the displaced
 * generation, clears all lane/rail/chat state, and bumps `authorityEpoch` so
 * delayed events from the prior authority can never repopulate the rail.
 */
export function setLiveStreamAuthority(
  state: LiveStreamReducerState,
  next: Partial<StreamAuthority>,
): boolean {
  const gateway = next.gateway?.trim() || null;
  const sourceGeneration = next.sourceGeneration?.trim() || null;
  const viewer = next.viewer?.trim() || null;
  const awaitingProof = Boolean(next.awaitingProof);
  const prev = state.authority;
  const identityChanged =
    (prev.gateway !== null && prev.gateway !== gateway) ||
    (prev.viewer !== null && prev.viewer !== viewer) ||
    (prev.sourceGeneration !== null &&
      sourceGeneration !== null &&
      prev.sourceGeneration !== sourceGeneration);
  if (identityChanged) {
    if (prev.sourceGeneration && prev.sourceGeneration !== sourceGeneration) {
      state.fencedGenerations.add(prev.sourceGeneration);
      if (state.fencedGenerations.size > MAX_FENCED_GENERATIONS) {
        const oldest = state.fencedGenerations.values().next().value;
        if (oldest !== undefined) state.fencedGenerations.delete(oldest);
      }
    }
    state.lanes.clear();
    state.dirtyRailLanes.clear();
    state.dirtyChatLanes.clear();
    state.immediatePending = false;
    state.awaitingFrameAck = false;
    state.lastFlowingEmitAt = -Infinity;
    state.authorityEpoch += 1;
  }
  state.authority = { gateway, sourceGeneration, viewer, awaitingProof };
  return identityChanged;
}

/**
 * Reject raw port payloads that arrive during a generation hold or carry a
 * mismatched gateway or fenced/stale sourceGeneration.
 */
export function admitsRawStreamMutation(
  state: LiveStreamReducerState,
  payload: unknown,
): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const auth = state.authority;
  if (auth.awaitingProof) return false;
  const raw = payload as Record<string, unknown>;
  const gateway = typeof raw.gateway === "string" ? raw.gateway.trim() : "";
  if (auth.gateway && gateway && gateway !== auth.gateway) return false;
  const sourceGen = typeof raw.sourceGeneration === "string" ? raw.sourceGeneration.trim() : "";
  if (sourceGen) {
    if (state.fencedGenerations.has(sourceGen)) return false;
    if (auth.sourceGeneration && sourceGen !== auth.sourceGeneration) return false;
  }
  return true;
}
