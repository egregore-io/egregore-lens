import {
  parseTerminalCommandReceipt,
  type NexusTerminalCommandReceipt,
} from "./sessionModelState";

export type NexusStreamTool = {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
};

export type NexusStreamRow = {
  id?: string | null;
  messageId?: string | null;
  streamEventId?: string | number | null;
  role: string;
  from?: string | null;
  when: number;
  text: string;
  tool?: NexusStreamTool | null;
  sourceSeq?: string | number | null;
};

export type NexusStreamCursor = {
  rowId: string;
  seq?: number | null;
};

export type NexusTranscriptPageMeta = {
  hasBefore: boolean;
  hasAfter?: boolean;
  beforeCursor: NexusStreamCursor | null;
  afterCursor?: NexusStreamCursor | null;
  headRootId?: string | null;
  headRevision?: number | null;
};

export type NexusQueueState =
  | "saving"
  | "queued"
  | "claimed"
  | "started"
  | "completed"
  | "failed"
  | "cancelled";

export type NexusRedirectMode = "native_steer" | "interrupt_and_send" | "none";

export type NexusQueueCommand = {
  commandId: string;
  clientMessageId?: string | null;
  sessionId?: string | null;
  text: string;
  state: NexusQueueState;
  mode?: string;
  createdAt: number;
  revision?: number;
  sequence?: number;
  error?: string | null;
};

export type NexusSessionStreamMutation = {
  session: string;
  laneKey?: string;
  gateway?: string;
  agentId?: string;
  runtimeSessionId?: string | null;
  op:
    | "upsert"
    | "append_text"
    | "append_tool_args"
    | "remove"
    | "settle"
    | "turn_active"
    | "lane_state"
    | "queue_snapshot"
    | "queue_transition"
    | "queue_authority"
    | "input_ack"
    | "input_error"
    | "command_receipt";
  row?: NexusStreamRow;
  rowId?: string;
  delta?: string;
  turnActive?: boolean;
  redirectMode?: NexusRedirectMode;
  commands?: readonly NexusQueueCommand[];
  command?: NexusQueueCommand;
  queueRevision?: number;
  queueSequence?: number;
  clientMessageId?: string | null;
  error?: string | Readonly<{ code: number; message: string }>;
  available?: boolean;
  phase?: NexusQueueErrPhase | string | null;
  seq?: number | null;
  sourceEventId?: string | null;
  sourceSeq?: string | number | null;
  commandKind?: string;
  commandId?: string;
  clientId?: string;
  sessionId?: string;
  state?: string;
  revision?: number;
  result?: unknown;
  callerId?: string | null;
  callerKind?: string | null;
  callerName?: string | null;
  callerSessionId?: string | null;
  callerAgentId?: string | null;
  callerPrincipalId?: string | null;
};

/** Gateway queue wire contract phases (Prism,
 * m_01234567bd3ee040256dde799db925e2): subscribe/hydrate failures are
 * socket-fatal and never reach this store; refresh/events failures arrive
 * as recoverable queue_authority outages. */
export type NexusQueueErrPhase = "subscribe" | "hydrate" | "refresh" | "events";

export type NexusQueueAuthority = {
  available: boolean;
  error: string | null;
  phase: NexusQueueErrPhase | null;
  restoredSeq: number | null;
};

const QUEUE_AUTHORITY_OK: NexusQueueAuthority = {
  available: true,
  error: null,
  phase: null,
  restoredSeq: null,
};

const QUEUE_ERR_PHASES: ReadonlySet<string> = new Set([
  "subscribe",
  "hydrate",
  "refresh",
  "events",
]);

export type NexusInputResult = { ok: boolean; error?: string };

export type NexusSessionStreamState = {
  runtimeSessionId: string | null;
  rows: ReadonlyMap<string, NexusStreamRow>;
  hasBefore: boolean;
  hasAfter: boolean;
  loadingBefore: boolean;
  beforeCursor: NexusStreamCursor | null;
  afterCursor: NexusStreamCursor | null;
  pactRootId: string | null;
  pactRevision: number | null;
  turnActive: boolean;
  redirectMode: NexusRedirectMode;
  queueCommands: ReadonlyMap<string, NexusQueueCommand>;
  queueRevision: number;
  queueSequence: number;
  queueAuthority: NexusQueueAuthority;
  inputResults: ReadonlyMap<string, NexusInputResult>;
  commandReceipts: ReadonlyMap<string, NexusTerminalCommandReceipt>;
  seenSourceEvents: ReadonlySet<string>;
  rowRevisions: ReadonlyMap<string, number>;
  openRowIds: ReadonlySet<string>;
  revision: number;
};

const EMPTY: NexusSessionStreamState = {
  runtimeSessionId: null,
  rows: new Map(),
  hasBefore: false,
  hasAfter: false,
  loadingBefore: false,
  beforeCursor: null,
  afterCursor: null,
  pactRootId: null,
  pactRevision: null,
  turnActive: false,
  redirectMode: "none",
  queueCommands: new Map(),
  queueRevision: 0,
  queueSequence: 0,
  queueAuthority: QUEUE_AUTHORITY_OK,
  inputResults: new Map(),
  commandReceipts: new Map(),
  seenSourceEvents: new Set(),
  rowRevisions: new Map(),
  openRowIds: new Set(),
  revision: 0,
};

export class NexusSessionStreamStore {
  private sessions = new Map<string, NexusSessionStreamState>();
  private terminalReceipts = new Map<string, NexusTerminalCommandReceipt>();
  private dismissedQueueCommands = new Map<string, Set<string>>();
  private artifactRevisions = new Map<string, number>();
  private listeners = new Set<() => void>();
  private batchDepth = 0;
  private batchDirty = false;

  constructor(
    private readonly onCommandReceipt?: (
      receipt: NexusTerminalCommandReceipt &
        Readonly<{ session: string; laneKey?: string }>,
    ) => void,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (session: string): NexusSessionStreamState =>
    this.sessions.get(session) ?? EMPTY;

  /** Narrow subscription token for Session Brief's live artifact overlay.
   * Text deltas do not change it, so the brief does not rescan a long
   * transcript on every streamed token. */
  getArtifactRevision = (session: string): number =>
    this.artifactRevisions.get(session) ?? 0;

  /** Drop only the rebuildable live projection for a deleted daemon identity. */
  discard(session: string): void {
    const removed = this.sessions.delete(session);
    this.dismissedQueueCommands.delete(session);
    const artifactRemoved = this.artifactRevisions.delete(session);
    if (removed || artifactRemoved) this.notify();
  }

  /** Bind rebuildable projection state to the daemon runtime lane. */
  bindRuntimeSession(session: string, runtimeSessionId: string): void {
    const current = this.getSnapshot(session);
    if (current.runtimeSessionId === runtimeSessionId) return;
    this.dismissedQueueCommands.delete(session);
    this.commit(session, {
      ...current,
      runtimeSessionId,
      hasBefore: false,
      hasAfter: false,
      loadingBefore: false,
      beforeCursor: null,
      afterCursor: null,
      turnActive: false,
      redirectMode: "none",
      queueCommands: new Map(),
      queueRevision: 0,
      queueSequence: 0,
      queueAuthority: QUEUE_AUTHORITY_OK,
      inputResults: new Map(),
      commandReceipts: new Map(),
    });
  }

  /** Hide one queue fact from this viewport without claiming runtime cancel. */
  dismissQueueCommand(session: string, commandId: string): void {
    const current = this.getSnapshot(session);
    if (!current.queueCommands.has(commandId)) return;
    const dismissed = this.dismissedQueueCommands.get(session) ?? new Set();
    if (dismissed.size >= SESSION_QUEUE_COMMAND_LIMIT) dismissed.clear();
    dismissed.add(commandId);
    this.dismissedQueueCommands.set(session, dismissed);
    const queueCommands = new Map(current.queueCommands);
    queueCommands.delete(commandId);
    this.commit(session, { ...current, queueCommands });
  }

  applyBatch(mutations: readonly NexusSessionStreamMutation[]): void {
    if (mutations.length === 0) return;
    this.batchDepth += 1;
    try {
      for (const mutation of mutations) this.apply(mutation);
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.notify();
      }
    }
  }

  seed(
    session: string,
    rows: readonly NexusStreamRow[],
    turnActive: boolean,
    startRevision = 0,
    page?: NexusTranscriptPageMeta,
    replaceSettledRows = false,
  ): void {
    const current = this.getSnapshot(session);
    const nextRows = new Map<string, NexusStreamRow>();
    const rowRevisions = new Map<string, number>();
    const openRowIds = new Set<string>();
    for (const row of rows) {
      const id = rowIdentity(row);
      nextRows.set(id, row);
      rowRevisions.set(id, current.revision + 1);
      if (row.tool?.status === "running") openRowIds.add(id);
    }
    // Events can arrive while the one-time snapshot invoke is in flight. Live
    // state wins so bootstrap can never rewind a growing row.
    for (const [id, row] of current.rows) {
      const snapshot = nextRows.get(id);
      const changedDuringBootstrap =
        (current.rowRevisions.get(id) ?? 0) > startRevision;
      const snapshotIsProvablyNewer =
        snapshot && isSourceNewer(snapshot.sourceSeq, row.sourceSeq);
      const sameLedger =
        !page?.headRootId ||
        !current.pactRootId ||
        page.headRootId === current.pactRootId;
      if (
        ((!replaceSettledRows && sameLedger) ||
          changedDuringBootstrap ||
          current.openRowIds.has(id)) &&
        (!snapshot ||
          isSourceNewer(row.sourceSeq, snapshot.sourceSeq) ||
          (changedDuringBootstrap && !snapshotIsProvablyNewer))
      ) {
        nextRows.set(id, row);
        rowRevisions.set(id, current.rowRevisions.get(id) ?? current.revision);
        if (current.openRowIds.has(id)) openRowIds.add(id);
      }
    }
    const orderedRows = sortRowsChronologically(nextRows);
    trimRows(orderedRows, rowRevisions, openRowIds);
    this.bumpArtifactRevision(session);
    this.commit(session, {
      ...current,
      rows: orderedRows,
      rowRevisions,
      openRowIds,
      hasBefore: page ? page.hasBefore : current.hasBefore,
      hasAfter: page ? Boolean(page.hasAfter) : current.hasAfter,
      loadingBefore: false,
      beforeCursor: page ? page.beforeCursor : current.beforeCursor,
      afterCursor: page ? (page.afterCursor ?? null) : current.afterCursor,
      pactRootId: page ? (page.headRootId ?? null) : current.pactRootId,
      pactRevision: page ? (page.headRevision ?? null) : current.pactRevision,
      turnActive:
        current.revision > startRevision ? current.turnActive : turnActive,
    });
  }

  setHistoryLoading(session: string, loadingBefore: boolean): void {
    const current = this.getSnapshot(session);
    if (current.loadingBefore === loadingBefore) return;
    this.commit(session, { ...current, loadingBefore });
  }

  /**
   * Retain the last verified viewport while discarding only cursor lineage.
   * The next read is therefore one bounded latest-page rebase, not another
   * request with an anchor PACT has already rejected.
   */
  invalidatePactCursors(session: string): void {
    const current = this.getSnapshot(session);
    this.commit(session, {
      ...current,
      hasBefore: false,
      hasAfter: false,
      loadingBefore: false,
      beforeCursor: null,
      afterCursor: null,
    });
  }

  prependPage(
    session: string,
    rows: readonly NexusStreamRow[],
    page: NexusTranscriptPageMeta,
  ): boolean {
    const current = this.getSnapshot(session);
    if (
      current.pactRootId &&
      page.headRootId &&
      current.pactRootId !== page.headRootId
    ) {
      this.commit(session, { ...current, loadingBefore: false });
      return false;
    }
    const combined = new Map<string, NexusStreamRow>();
    const rowRevisions = new Map(current.rowRevisions);
    const openRowIds = new Set(current.openRowIds);
    for (const row of rows) {
      const id = rowIdentity(row);
      combined.set(id, row);
      rowRevisions.set(id, current.revision + 1);
      if (row.tool?.status === "running") openRowIds.add(id);
    }
    // The already-mounted WebStream/current page is the authoritative overlay.
    for (const [id, row] of current.rows) combined.set(id, row);
    const orderedRows = sortRowsChronologically(combined);
    trimRows(orderedRows, rowRevisions, openRowIds);
    this.commit(session, {
      ...current,
      rows: orderedRows,
      rowRevisions,
      openRowIds,
      hasBefore: page.hasBefore,
      loadingBefore: false,
      beforeCursor: page.beforeCursor,
      pactRootId: page.headRootId ?? current.pactRootId,
      pactRevision: page.headRevision ?? current.pactRevision,
    });
    return true;
  }

  appendPage(
    session: string,
    rows: readonly NexusStreamRow[],
    page: NexusTranscriptPageMeta,
  ): boolean {
    const current = this.getSnapshot(session);
    if (
      current.pactRootId &&
      page.headRootId &&
      current.pactRootId !== page.headRootId
    ) {
      return false;
    }
    const combined = new Map(current.rows);
    const rowRevisions = new Map(current.rowRevisions);
    const openRowIds = new Set(current.openRowIds);
    let artifactsChanged = false;
    for (const row of rows) {
      const id = rowIdentity(row);
      const existing = combined.get(id);
      if (
        !existing ||
        !isSourceNewer(existing.sourceSeq, row.sourceSeq) ||
        (!existing.text && Boolean(row.text))
      ) {
        combined.set(id, row);
        rowRevisions.set(id, current.revision + 1);
        if (row.tool?.status === "running") openRowIds.add(id);
        else if (row.tool) openRowIds.delete(id);
      }
      artifactsChanged ||= Boolean(row.tool);
    }
    const orderedRows = sortRowsChronologically(combined);
    trimRows(orderedRows, rowRevisions, openRowIds);
    if (artifactsChanged) this.bumpArtifactRevision(session);
    this.commit(session, {
      ...current,
      rows: orderedRows,
      rowRevisions,
      openRowIds,
      hasAfter: Boolean(page.hasAfter),
      afterCursor: page.afterCursor ?? current.afterCursor,
      pactRootId: page.headRootId ?? current.pactRootId,
      pactRevision: page.headRevision ?? current.pactRevision,
    });
    return true;
  }

  apply(mutation: NexusSessionStreamMutation): void {
    if (!mutation.session) return;
    const laneKey = mutation.laneKey?.trim() || mutation.session;
    if (laneKey !== mutation.session) {
      mutation = { ...mutation, session: laneKey, laneKey };
    }
    const current = this.getSnapshot(mutation.session);
    if (
      mutation.runtimeSessionId &&
      current.runtimeSessionId &&
      mutation.runtimeSessionId !== current.runtimeSessionId
    ) {
      return;
    }
    const sourceIdentity = mutationIdentity(mutation);
    if (sourceIdentity && current.seenSourceEvents.has(sourceIdentity)) {
      return;
    }
    const seenSourceEvents = sourceIdentity
      ? boundedSourceSet(current.seenSourceEvents, sourceIdentity)
      : current.seenSourceEvents;
    if (mutation.op === "command_receipt") {
      if (
        !current.runtimeSessionId ||
        !mutation.runtimeSessionId ||
        mutation.runtimeSessionId !== current.runtimeSessionId ||
        mutation.sessionId !== current.runtimeSessionId
      ) {
        return;
      }
      const receipt = parseTerminalCommandReceipt(mutation);
      if (!receipt) return;
      const receiptKey = JSON.stringify([
        mutation.laneKey ?? current.runtimeSessionId,
        receipt.clientId,
      ]);
      const previous = this.terminalReceipts.get(receiptKey);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(receipt)) return;
        return;
      }
      if (this.terminalReceipts.size >= 128) {
        const oldest = this.terminalReceipts.keys().next().value;
        if (typeof oldest === "string") this.terminalReceipts.delete(oldest);
      }
      this.terminalReceipts.set(receiptKey, receipt);
      const commandReceipts = new Map(current.commandReceipts);
      if (commandReceipts.size >= 128) {
        const oldest = commandReceipts.keys().next().value;
        if (typeof oldest === "string") commandReceipts.delete(oldest);
      }
      commandReceipts.set(receiptKey, receipt);
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        commandReceipts,
      });
      this.onCommandReceipt?.({
        session: mutation.session,
        ...(mutation.laneKey ? { laneKey: mutation.laneKey } : {}),
        ...receipt,
      });
      return;
    }
    if (mutation.op === "turn_active") {
      if (current.turnActive !== Boolean(mutation.turnActive)) {
        this.bumpArtifactRevision(mutation.session);
      }
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        turnActive: Boolean(mutation.turnActive),
      });
      return;
    }
    if (mutation.op === "lane_state") {
      if (
        mutation.turnActive !== undefined &&
        mutation.turnActive !== current.turnActive
      ) {
        this.bumpArtifactRevision(mutation.session);
      }
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        turnActive:
          mutation.turnActive === undefined
            ? current.turnActive
            : mutation.turnActive,
        redirectMode: mutation.redirectMode ?? current.redirectMode,
        queueRevision: Math.max(
          current.queueRevision,
          mutation.queueRevision ?? 0,
        ),
        queueSequence: Math.max(
          current.queueSequence,
          mutation.queueSequence ?? 0,
        ),
      });
      return;
    }
    if (mutation.op === "queue_snapshot") {
      const sequence = mutation.queueSequence ?? 0;
      if (sequence < current.queueSequence) return;
      const queueCommands = new Map<string, NexusQueueCommand>();
      const dismissed = this.dismissedQueueCommands.get(mutation.session);
      for (const command of mutation.commands ?? []) {
        if (!command.commandId) continue;
        if (dismissed?.has(command.commandId)) continue;
        queueCommands.set(command.commandId, command);
      }
      trimQueueCommands(queueCommands);
      if (
        mutation.turnActive !== undefined &&
        mutation.turnActive !== current.turnActive
      ) {
        this.bumpArtifactRevision(mutation.session);
      }
      this.commit(mutation.session, {
        ...current,
        runtimeSessionId: mutation.runtimeSessionId ?? current.runtimeSessionId,
        seenSourceEvents,
        queueCommands,
        queueRevision: mutation.queueRevision ?? current.queueRevision,
        queueSequence: sequence,
        redirectMode: mutation.redirectMode ?? current.redirectMode,
        turnActive:
          mutation.turnActive === undefined
            ? current.turnActive
            : mutation.turnActive,
      });
      return;
    }
    if (mutation.op === "queue_transition" && mutation.command) {
      const sequence = mutation.queueSequence ?? mutation.command.sequence ?? 0;
      if (sequence > 0 && sequence <= current.queueSequence) return;
      const queueCommands = new Map(current.queueCommands);
      if (
        this.dismissedQueueCommands
          .get(mutation.session)
          ?.has(mutation.command.commandId)
      ) {
        this.commit(mutation.session, {
          ...current,
          queueRevision:
            mutation.queueRevision ??
            mutation.command.revision ??
            current.queueRevision,
          queueSequence: Math.max(current.queueSequence, sequence),
          redirectMode: mutation.redirectMode ?? current.redirectMode,
        });
        return;
      }
      let optimisticId: string | null = null;
      if (mutation.command.clientMessageId) {
        for (const [id, queued] of queueCommands) {
          if (
            id !== mutation.command.commandId &&
            queued.clientMessageId === mutation.command.clientMessageId
          ) {
            optimisticId = id;
            queueCommands.delete(id);
          }
        }
      }
      const previous =
        queueCommands.get(mutation.command.commandId) ??
        (optimisticId ? current.queueCommands.get(optimisticId) : undefined);
      queueCommands.set(mutation.command.commandId, {
        ...previous,
        ...mutation.command,
        text: mutation.command.text || previous?.text || "",
        createdAt:
          mutation.command.createdAt || previous?.createdAt || Date.now(),
      });
      trimQueueCommands(queueCommands);
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        queueCommands,
        queueRevision:
          mutation.queueRevision ??
          mutation.command.revision ??
          current.queueRevision,
        queueSequence: Math.max(current.queueSequence, sequence),
        redirectMode: mutation.redirectMode ?? current.redirectMode,
      });
      return;
    }
    if (mutation.op === "queue_authority") {
      // Gateway wire contract: fatal:false queue.err degrades authority;
      // queue.restored re-arms it. Queue facts themselves stay untouched —
      // authority only gates whether the affordance may trust/act on them.
      if (mutation.available === false) {
        const phase =
          typeof mutation.phase === "string" &&
          QUEUE_ERR_PHASES.has(mutation.phase)
            ? (mutation.phase as NexusQueueErrPhase)
            : null;
        this.commit(mutation.session, {
          ...current,
          queueAuthority: {
            available: false,
            error:
              typeof mutation.error === "string"
                ? mutation.error
                : "queue authority degraded",
            phase,
            restoredSeq: current.queueAuthority.restoredSeq,
          },
        });
        return;
      }
      // Restore requires an explicit boolean true (Bravo's review,
      // m_012345675cd54e08d9490b541b0d0cbe). Malformed frames with absent
      // or non-boolean availability must not clear a real outage.
      if (mutation.available !== true) return;
      this.commit(mutation.session, {
        ...current,
        queueAuthority: {
          available: true,
          error: null,
          phase: null,
          restoredSeq:
            typeof mutation.seq === "number"
              ? mutation.seq
              : current.queueAuthority.restoredSeq,
        },
      });
      return;
    }
    if (mutation.op === "input_ack" || mutation.op === "input_error") {
      if (!mutation.clientMessageId) return;
      const inputResults = new Map(current.inputResults);
      if (
        inputResults.size >= 128 &&
        !inputResults.has(mutation.clientMessageId)
      ) {
        const oldest = inputResults.keys().next().value;
        if (typeof oldest === "string") inputResults.delete(oldest);
      }
      inputResults.set(mutation.clientMessageId, {
        ok: mutation.op === "input_ack",
        ...(typeof mutation.error === "string"
          ? { error: mutation.error }
          : {}),
      });
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        inputResults,
      });
      return;
    }
    if (mutation.op === "settle") {
      const openRowIds = new Set(current.openRowIds);
      if (mutation.rowId) openRowIds.delete(mutation.rowId);
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        openRowIds,
      });
      return;
    }

    const rows = new Map(current.rows);
    const rowRevisions = new Map(current.rowRevisions);
    const openRowIds = new Set(current.openRowIds);
    let artifactsChanged = false;
    if (mutation.op === "remove" && mutation.rowId) {
      artifactsChanged = Boolean(rows.get(mutation.rowId)?.tool);
      rows.delete(mutation.rowId);
      rowRevisions.delete(mutation.rowId);
      openRowIds.delete(mutation.rowId);
    } else if (mutation.op === "upsert" && mutation.row) {
      const id = rowIdentity(mutation.row);
      const previous = rows.get(id);
      const incomingSourceSeq = mutation.sourceSeq ?? mutation.row.sourceSeq;
      if (!previous || !isSourceNewer(previous.sourceSeq, incomingSourceSeq)) {
        // Upsert is an authoritative row snapshot, not a delta. Reconnect and
        // settled replays redraw incomplete rows by stable message/tool id.
        rows.set(id, {
          ...mutation.row,
          sourceSeq: incomingSourceSeq,
        });
        rowRevisions.set(id, current.revision + 1);
        if (
          mutation.row.tool?.status === "running" ||
          (Boolean(mutation.row.messageId) && mutation.row.text === "")
        ) {
          openRowIds.add(id);
        } else if (mutation.row.tool) {
          openRowIds.delete(id);
        }
        artifactsChanged = Boolean(mutation.row.tool);
      }
    } else if (mutation.rowId && typeof mutation.delta === "string") {
      const existing = rows.get(mutation.rowId) ?? fallbackRow(mutation.rowId);
      if (mutation.op === "append_text") {
        rows.set(mutation.rowId, {
          ...existing,
          text: existing.text + mutation.delta,
          sourceSeq: mutation.sourceSeq ?? existing.sourceSeq,
        });
        rowRevisions.set(mutation.rowId, current.revision + 1);
        openRowIds.add(mutation.rowId);
      } else if (mutation.op === "append_tool_args" && existing.tool) {
        rows.set(mutation.rowId, {
          ...existing,
          sourceSeq: mutation.sourceSeq ?? existing.sourceSeq,
          tool: { ...existing.tool, args: existing.tool.args + mutation.delta },
        });
        rowRevisions.set(mutation.rowId, current.revision + 1);
        openRowIds.add(mutation.rowId);
        artifactsChanged = true;
      }
    }
    trimRows(rows, rowRevisions, openRowIds);
    if (artifactsChanged) this.bumpArtifactRevision(mutation.session);
    this.commit(mutation.session, {
      ...current,
      seenSourceEvents,
      rows,
      rowRevisions,
      openRowIds,
    });
  }

  private commit(session: string, state: NexusSessionStreamState): void {
    this.sessions.set(session, { ...state, revision: state.revision + 1 });
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    this.notify();
  }

  private bumpArtifactRevision(session: string): void {
    this.artifactRevisions.set(session, this.getArtifactRevision(session) + 1);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

export const SESSION_STREAM_ROW_LIMIT = 5_000;
export const SESSION_QUEUE_COMMAND_LIMIT = 128;

function trimQueueCommands(commands: Map<string, NexusQueueCommand>): void {
  if (commands.size <= SESSION_QUEUE_COMMAND_LIMIT) return;
  for (const [id, command] of commands) {
    if (
      command.state === "completed" ||
      command.state === "failed" ||
      command.state === "cancelled"
    ) {
      commands.delete(id);
      if (commands.size <= SESSION_QUEUE_COMMAND_LIMIT) return;
    }
  }
  while (commands.size > SESSION_QUEUE_COMMAND_LIMIT) {
    const oldest = commands.keys().next().value;
    if (typeof oldest !== "string") return;
    commands.delete(oldest);
  }
}

function trimRows(
  rows: Map<string, NexusStreamRow>,
  rowRevisions: Map<string, number>,
  openRowIds: Set<string>,
): void {
  while (rows.size > SESSION_STREAM_ROW_LIMIT) {
    const settled = [...rows.keys()].find((id) => !openRowIds.has(id));
    const oldest = settled ?? rows.keys().next().value;
    if (typeof oldest !== "string") return;
    rows.delete(oldest);
    rowRevisions.delete(oldest);
    openRowIds.delete(oldest);
  }
}

function sortRowsChronologically(
  rows: ReadonlyMap<string, NexusStreamRow>,
): Map<string, NexusStreamRow> {
  return new Map(
    [...rows.entries()].sort((left, right) => {
      return Number(left[1].when || 0) - Number(right[1].when || 0);
    }),
  );
}

export function rowIdentity(row: NexusStreamRow): string {
  if (row.messageId) return row.messageId;
  if (row.tool?.id) return `tool:${row.tool.id}`;
  if (row.id) return row.id;
  return `row:${row.when}:${row.role}`;
}

function boundedSourceSet(
  current: ReadonlySet<string>,
  sourceEventId: string,
): ReadonlySet<string> {
  const next = new Set(current);
  if (next.size >= 2048) next.clear();
  next.add(sourceEventId);
  return next;
}

function mutationIdentity(mutation: NexusSessionStreamMutation): string | null {
  if (!mutation.sourceEventId) return null;
  const rowId =
    mutation.rowId ?? (mutation.row ? rowIdentity(mutation.row) : "");
  return `${mutation.sourceEventId}:${mutation.op}:${rowId}`;
}

function isSourceNewer(
  candidate: string | number | null | undefined,
  baseline: string | number | null | undefined,
): boolean {
  if (candidate == null || baseline == null) return false;
  const candidateNumber = Number(candidate);
  const baselineNumber = Number(baseline);
  if (Number.isFinite(candidateNumber) && Number.isFinite(baselineNumber)) {
    return candidateNumber > baselineNumber;
  }
  return String(candidate) > String(baseline);
}

function fallbackRow(id: string): NexusStreamRow {
  return {
    id,
    messageId: id.startsWith("tool:") ? null : id,
    role: id.startsWith("tool:") ? "tool" : "agent",
    // Synthetic row: the true fact time is unknown. NEVER stamp ingest time
    // (Date.now()) — replayed history would all render as "0s ago". 0 means
    // "unknown"; consumers must not present it as a real timestamp.
    when: 0,
    text: "",
    tool: id.startsWith("tool:")
      ? {
          id: id.slice(5),
          name: "tool",
          status: "running",
          args: "",
          result: "",
        }
      : null,
  };
}
