/**
 * T-1170 B2: the renderer's view of `lens.nexus/asks`.
 *
 * The asks table (plugin backend) is the state; this ledger loads it with
 * `asks_list`, follows the lane for live changes, and resumes from the table
 * after a gap (plan section 7). A record is kept only if its seq is newer than
 * the one held, so a late or replayed event never wins over the table.
 *
 * Records carry ids and state only. The ledger lets a reloaded lane show its
 * recently settled asks (who answered, which option kind, which Lens rule),
 * which the per-watch stream alone loses on reload.
 */
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import type { HookSettlement, LaneHookRequest } from "./hookRequestTypes";
import type { PluginContext } from "./plugin-api";

export const ASKS_LANE = "lens.nexus/asks";
const SETTLED_PER_LANE = 8;

export type AskState = "open" | "gone" | HookSettlement["state"];

export type AskRecord = {
  askKey: string;
  requestId: string;
  gatewayUrl: string;
  agentId: string;
  sessionId: string;
  node?: string;
  runtimeId: string;
  harness: string;
  method: "session/request_permission" | "elicitation/create";
  kind: "permission" | "form" | "url" | "question";
  toolCallId?: string;
  toolKind?: string;
  state: AskState;
  createdAtMs: number;
  deadlineAtMs?: number;
  resolvedBy?: string;
  settledAtMs?: number;
  selectedOptionId?: string;
  outcome?: string;
  approvalRuleId?: string;
  error?: string;
  lastSeq: number;
};

type ListResult = {
  headSeq: number;
  records: AskRecord[];
  tombstones: { key: string; lastSeq: number }[];
  fullReload: boolean;
};

type LedgerContext = Pick<PluginContext, "backend"> & { lanes?: PluginContext["lanes"] };

const SETTLED_STATES = new Set<AskState>(["settled", "dismissed", "expired", "delivery_unknown"]);

export class AsksLedger {
  private readonly byKey = new Map<string, AskRecord>();
  private readonly listeners = new Set<() => void>();
  private headSeq = 0;
  private subscription: { close(): void } | undefined;
  private disposed = false;
  private resuming: Promise<void> | undefined;

  constructor(private readonly ctx: LedgerContext) {}

  /** Subscribe first, then load: the newer-seq rule makes the order safe. */
  async start(): Promise<void> {
    const lanes = this.ctx.lanes;
    if (lanes) {
      try {
        const subscription = await lanes.subscribe(
          ASKS_LANE,
          (event) => {
            const payload = event.payload as Partial<AskRecord> | null;
            if (!payload || typeof event.key !== "string") return;
            if (event.type === "ask.pruned") this.remove(event.key, event.seq);
            else this.apply({ ...(payload as AskRecord), askKey: event.key, lastSeq: event.seq });
          },
          { onGap: () => void this.resume() },
        );
        if (this.disposed) subscription.close();
        else this.subscription = subscription;
      } catch {
        /* An older host without lanes: the table still loads below. */
      }
    }
    await this.load(0);
  }

  records(): readonly AskRecord[] {
    return [...this.byKey.values()].sort((a, b) => a.lastSeq - b.lastSeq);
  }

  /** The lane's most recently settled asks, oldest first, at most 8. */
  settledFor(lane: ExactAgentIdentity): AskRecord[] {
    return [...this.byKey.values()]
      .filter(
        (r) =>
          r.gatewayUrl === lane.gatewayUrl &&
          r.agentId === lane.agentId &&
          r.sessionId === lane.sessionId &&
          (r.node ?? undefined) === (lane.node ?? undefined) &&
          SETTLED_STATES.has(r.state),
      )
      .sort((a, b) => (a.settledAtMs ?? 0) - (b.settledAtMs ?? 0))
      .slice(-SETTLED_PER_LANE);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.subscription?.close();
    this.subscription = undefined;
    this.listeners.clear();
  }

  private resume(): Promise<void> {
    this.resuming ??= this.load(this.headSeq).finally(() => {
      this.resuming = undefined;
    });
    return this.resuming;
  }

  private async load(afterSeq: number): Promise<void> {
    let result: ListResult;
    try {
      result = (await this.ctx.backend.invoke("asks_list", { afterSeq })) as ListResult;
    } catch {
      return;
    }
    if (this.disposed || !result) return;
    if (result.fullReload) {
      this.byKey.clear();
      this.headSeq = 0;
      await this.load(0);
      return;
    }
    for (const record of result.records ?? []) this.apply(record, false);
    for (const tombstone of result.tombstones ?? []) this.remove(tombstone.key, tombstone.lastSeq, false);
    this.headSeq = Math.max(this.headSeq, result.headSeq ?? 0);
    this.notify();
  }

  private apply(record: AskRecord, notify = true): void {
    const held = this.byKey.get(record.askKey);
    if (held && held.lastSeq >= record.lastSeq) return;
    this.byKey.set(record.askKey, record);
    this.headSeq = Math.max(this.headSeq, record.lastSeq);
    if (notify) this.notify();
  }

  private remove(key: string, seq: number, notify = true): void {
    const held = this.byKey.get(key);
    if (held && held.lastSeq >= seq) return;
    this.byKey.delete(key);
    this.headSeq = Math.max(this.headSeq, seq);
    if (notify) this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

/** A settled ask as the same scrubbed row `retired()` keeps: display fields only. */
export function retiredFromAsk(record: AskRecord, lane: ExactAgentIdentity): LaneHookRequest | undefined {
  if (!SETTLED_STATES.has(record.state)) return undefined;
  const base = {
    gatewayUrl: lane.gatewayUrl,
    agentId: record.agentId,
    sessionId: record.sessionId,
    ...(lane.node ? { node: lane.node } : {}),
    requestId: record.requestId,
    runtimeId: record.runtimeId,
    harness: record.harness,
    createdAtMs: record.createdAtMs,
    ...(record.deadlineAtMs !== undefined ? { deadlineAtMs: record.deadlineAtMs } : {}),
    state: record.state as HookSettlement["state"],
    resolvedBy: record.resolvedBy,
    settledAtMs: record.settledAtMs,
    selectedOptionId: record.selectedOptionId,
    ...(record.error === "persistence_failed" || record.error === "request_detached" ? { error: record.error } : {}),
    ...(record.approvalRuleId ? { approvalRuleId: record.approvalRuleId } : {}),
    streamIncarnation: "",
    offerSeq: -1,
    restored: true,
    submitting: false,
  };
  if (record.method === "session/request_permission") {
    return {
      ...base,
      method: "session/request_permission",
      toolCall: { toolCallId: record.toolCallId ?? record.requestId, title: "Tool approval" },
      options: [],
    } as LaneHookRequest;
  }
  return {
    ...base,
    method: "elicitation/create",
    mode: record.kind === "url" ? "url" : "form",
    message: "Request",
  } as LaneHookRequest;
}
