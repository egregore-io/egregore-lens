import type { NexusConversationRow } from "./chatContract";
import { operatorInput, type NexusQueueCommand, type NexusSessionStreamStore } from "./sessionStreamStore";

type Submission = {
  key: string;
  clientMessageId: string;
  retiredClients: Set<string>;
  gateway: string;
  agentId: string;
  sessionId: string;
  text: string;
  when: number;
  anchors: readonly string[];
  status: NonNullable<NexusConversationRow["outgoingStatus"]>;
  reason?: string;
  retryable: boolean;
  /** Only an explicit pre-dispatch refusal allows this action. */
  retry?: (clientId: string) => Promise<void>;
  isCurrent(): boolean;
};

type Pointer = { lane: string; row: Submission };
const MAX_ROWS = 256;
const UNKNOWN: NonNullable<NexusConversationRow["outgoingStatus"]> = "unconfirmed";

const marker = (row: NexusConversationRow) => row.messageId || row.occurrenceId || row.key;
function lastIndex<T>(rows: readonly T[], matches: (row: T) => boolean) {
  for (let index = rows.length - 1; index >= 0; index -= 1) if (matches(rows[index]!)) return index;
  return -1;
}
const owned = (command: NexusQueueCommand) => command.correlationOwned === true ||
  (!command.sequence && command.correlationOwned !== false && !command.localProjectionId &&
    (command.state === "saving" || command.state === "failed"));

/** Local submitted rows, not history or another execution queue. Nothing here
 * is kept, exported, or written back to the canonical session stream. */
export class SessionOutgoingRows {
  private readonly rows = new Map<string, Pointer>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  readonly getRevision = () => this.revision;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private change() {
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  clear() {
    if (!this.rows.size) return;
    this.rows.clear();
    this.change();
  }

  begin(lane: string, options: {
    clientMessageId: string; gateway: string; agentId: string; sessionId: string; text: string;
    canonical: readonly NexusConversationRow[]; isCurrent(): boolean;
    retry?: (clientId: string) => Promise<void>;
  }) {
    for (const { lane: key, row } of this.rows.values()) {
      if (key === lane && row.clientMessageId === options.clientMessageId) return;
    }
    const key = `outgoing:${options.clientMessageId}`;
    const anchors = options.canonical.filter((row) => !row.evidence).slice(-8).map(marker);
    if (this.rows.size >= MAX_ROWS) {
      const oldestSettled = [...this.rows].find(([, item]) => item.row.status === "delivered")?.[0];
      this.rows.delete(oldestSettled ?? this.rows.keys().next().value!);
    }
    this.rows.set(key, { lane, row: {
      key, clientMessageId: options.clientMessageId, retiredClients: new Set(),
      gateway: options.gateway, agentId: options.agentId, sessionId: options.sessionId,
      text: options.text, when: Date.now(), anchors, status: "sent", retryable: false,
      retry: options.retry, isCurrent: options.isCurrent,
    } });
    this.change();
  }

  refuse(lane: string, clientMessageId: string, error: string, retryable: boolean): boolean {
    const item = [...this.rows.values()].find((item) => item.lane === lane &&
      item.row.clientMessageId === clientMessageId && item.row.isCurrent());
    if (!item || item.row.status === "delivered") return false;
    item.row.status = "failed";
    item.row.reason = error;
    item.row.retryable = retryable && item.row.retry !== undefined;
    this.change();
    return true;
  }

  /** Used by the existing Gateway recording reconciliation when the native
   * input is outside the visible history window. Its caller already verifies
   * the exact lane, command, client ID and body against the scoped result. */
  confirmRecorded(lane: string, clientMessageId: string, text: string): void {
    const item = [...this.rows.values()].find((item) => item.lane === lane &&
      item.row.clientMessageId === clientMessageId && item.row.text === text);
    if (!item || item.row.status === "delivered") return;
    item.row.status = "delivered";
    item.row.reason = undefined;
    item.row.retryable = false;
    this.change();
  }

  async retry(lane: string, rowId: string, clientMessageId: () => string) {
    const item = this.rows.get(rowId);
    if (!item || item.lane !== lane || !item.row.isCurrent() ||
        item.row.status !== "failed" || !item.row.retryable || !item.row.retry) {
      throw new Error("This message can no longer be retried in this conversation.");
    }
    const row = item.row;
    const id = clientMessageId();
    row.retiredClients.add(row.clientMessageId);
    if (row.retiredClients.size > 16) row.retiredClients.delete(row.retiredClients.values().next().value!);
    row.clientMessageId = id;
    row.status = "sent";
    row.reason = undefined;
    row.retryable = false;
    this.change();
    try {
      await item.row.retry!(id);
    } catch (error) {
      // The owner classified any actual wire refusal before returning. Other
      // exceptions here are local validation of this exact retry.
      if (row.status === "sent") this.refuse(lane, id, error instanceof Error ? error.message : String(error), true);
      throw error;
    }
  }

  observe(stream: NexusSessionStreamStore) {
    let changed = false;
    const byLane = new Map<string, Submission[]>();
    for (const { lane, row } of this.rows.values()) {
      if (row.status === "delivered") continue;
      const waiting = byLane.get(lane) ?? [];
      waiting.push(row);
      byLane.set(lane, waiting);
    }
    for (const [lane, waiting] of byLane) {
      const snapshot = stream.getSnapshot(lane);
      const commands = new Map([...snapshot.queueCommands.values()].flatMap((cmd) =>
        cmd.clientMessageId && owned(cmd) ? [[cmd.clientMessageId, cmd] as const] : []));
      const received = new Map<string, { gateway: string; agentId: string; sessionId: string; text: string }>();
      for (const row of snapshot.rows.values()) {
        // A live operator echo (including one from queue acceptance) is not
        // the harness's committed record and cannot prove delivery.
        if (!row.evidence) continue;
        const input = operatorInput(row);
        if (input?.clientMessageId) received.set(input.clientMessageId, {
          ...row.evidence.binding,
          text: input.text,
        });
      }
      for (const row of waiting) {
        const command = commands.get(row.clientMessageId);
        const exact = command?.sessionId === row.sessionId ? command : null;
        const observed = received.get(row.clientMessageId);
        const text = exact?.text || row.text;
        const delivered = observed?.sessionId === row.sessionId && observed.agentId === row.agentId &&
          observed.gateway.replace(/\/+$/u, "") === row.gateway.replace(/\/+$/u, "") && observed.text === text;
        const uncertain = Boolean(exact?.deliveryEvidence);
        const failed = exact?.state === "failed" || exact?.state === "cancelled";
        const next = delivered ? "delivered" : uncertain ? UNKNOWN : failed ? "failed"
          : exact && exact.state !== "saving" ? "sent" : row.status;
        const reason = delivered ? undefined : uncertain || failed
          ? exact?.error ?? (exact?.state === "cancelled" ? "Cancelled" : undefined)
          : next === "sent" ? undefined : row.reason;
        if (next !== row.status || reason !== row.reason || text !== row.text) {
          row.status = next;
          row.reason = reason;
          row.text = text;
          if (next !== "failed") row.retryable = false;
          changed = true;
        }
      }
    }
    if (changed) this.change();
  }

  /** Keep queue controls while genuine pending work exists, not a second
   * error/retry or confirmed status for a message already in the transcript. */
  replacesQueueRow(lane: string, clientMessageId: string | undefined | null, state: string | undefined) {
    return clientMessageId !== undefined && clientMessageId !== null &&
      [...this.rows.values()].some((item) => item.lane === lane &&
        ((item.row.clientMessageId === clientMessageId &&
        (item.row.status === "delivered" || (item.row.retryable && state === "failed"))) ||
        (state === "failed" && item.row.retiredClients.has(clientMessageId))));
  }

  project(lane: string, canonical: readonly NexusConversationRow[], me: string,
    interruptedReplacements?: ReadonlyMap<string, readonly string[]>,
  ): readonly NexusConversationRow[] {
    const outgoing = [...this.rows.values()].filter((item) => item.lane === lane).map(({ row }) => row);
    if (!outgoing.length) return canonical;
    const byClient = new Map(outgoing.map((row) => [row.clientMessageId, row]));
    const echo = new Map<Submission, NexusConversationRow>();
    const rows = canonical.filter((row) => {
      if (!row.mine || row.evidence || row.channel || row.tool) return true;
      const aliases = interruptedReplacements?.get(row.clientMessageId ?? "");
      const local = byClient.get(row.clientMessageId ?? "") ?? byClient.get(row.messageId ?? "") ??
        aliases?.map((id) => byClient.get(id)).find(Boolean);
      if (!local) return true;
      echo.set(local, row);
      return false;
    });
    const localKeys = new Set(outgoing.map(({ key }) => key));
    for (const local of outgoing) {
      const canonicalEcho = echo.get(local);
      const post: NexusConversationRow = {
        ...canonicalEcho,
        key: local.key, author: me, authorKind: "human", sessionId: local.sessionId,
        mine: true, body: local.text, when: local.when, clientMessageId: local.clientMessageId,
        gapBefore: undefined,
        outgoingStatus: local.status, outgoingReason: local.reason, outgoingRetryable: local.retryable,
      };
      // Keep the insertion boundary captured before dispatch. A late echo's
      // timestamp, cursor and receipt do not get to choose another position.
      const anchor = lastIndex(rows, (row) => local.anchors.includes(marker(row)));
      let position = anchor >= 0 ? anchor + 1 : lastIndex(rows, (row) => row.when <= local.when) + 1;
      while (position < rows.length && localKeys.has(rows[position]!.key)) position += 1;
      rows.splice(position, 0, post);
    }
    return rows;
  }
}
