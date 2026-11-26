import type { ExactAgentIdentity } from "./exactAgentSideChat";
import { reportLaneAttention } from "./laneAttention";
import { isLivePresence } from "./model";
import type { PluginContext } from "./plugin-api";
import type { NexusSnapshot } from "./store";
import { agentTerminalEndpoint } from "./terminalEndpoint";
import {
  nonempty,
  object,
  readHookRequest,
  readSettlement,
  retired,
  type HookRequestAnswer,
  type HookSettlement,
  type LaneHookRequest,
} from "./hookRequestTypes";

export type { LaneHookRequest, HookRequestAnswer, PermissionOption } from "./hookRequestTypes";
type Lane = ExactAgentIdentity;
const EMPTY: readonly LaneHookRequest[] = [];
const keyOf = (lane: Lane) => agentTerminalEndpoint("", lane).endpointId;
type Watch = {
  lane: Lane;
  id: string;
  incarnation: string | null;
  runtime: string | null;
  seq: number;
  rows: readonly LaneHookRequest[];
  releaseAttention?: () => void;
  started: boolean;
  ready: boolean;
};

export class HookRequestStore {
  private readonly listeners = new Set<() => void>();
  private readonly mounted = new Map<string, { lane: Lane; refs: number }>();
  private readonly watches = new Map<string, Watch>();
  private background = new Map<string, Lane>();
  private source: string | null = null;
  private epoch: number | undefined;
  private disposed = false;
  private readonly unsubscribe?: () => void;
  private readonly registration?: Promise<void>;

  constructor(
    private readonly ctx: Pick<PluginContext, "events" | "backend">,
    loadRoster?: () => Promise<void>,
  ) {
    try {
      const off = ctx.events.on("hook-requests", (raw: unknown) => this.receive(raw));
      this.unsubscribe = off;
      this.registration = off?.ready;
      // A host without this event capability cannot safely start a request watch.
      void this.registration
        ?.then(() => {
          if (!this.disposed) return loadRoster?.();
        })
        .catch(() => {});
    } catch {
      /* Older hosts may not expose the stream. */
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  forLane(lane: Lane): readonly LaneHookRequest[] {
    return this.watches.get(keyOf(lane))?.rows ?? EMPTY;
  }

  reconcile(snapshot: NexusSnapshot) {
    if (this.disposed) return;
    const { status, sourceEpoch, rosterEpoch } = snapshot;
    const source =
      status?.connected &&
      status.writeAuthenticated &&
      sourceEpoch !== undefined &&
      rosterEpoch === sourceEpoch
        ? status.gatewayUrl || null
        : null;
    if (source !== this.source || sourceEpoch !== this.epoch) {
      this.source = source;
      this.epoch = sourceEpoch;
      for (const watch of this.watches.values()) this.stop(watch);
    }
    this.background.clear();
    if (source) {
      for (const member of snapshot.members) {
        if (
          member.agent !== "agy" ||
          !isLivePresence(member.presence) ||
          !member.agentId ||
          !member.sessionId
        )
          continue;
        const lane = { gatewayUrl: source, agentId: member.agentId, sessionId: member.sessionId };
        this.background.set(keyOf(lane), lane);
      }
    }
    this.sync();
  }

  watchLane(lane: Lane): () => void {
    if (this.disposed || !lane.gatewayUrl || !lane.sessionId || !lane.agentId) return () => {};
    const key = keyOf(lane);
    const entry = this.mounted.get(key) ?? { lane, refs: 0 };
    entry.refs++;
    this.mounted.set(key, entry);
    this.sync();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--entry.refs === 0) this.mounted.delete(key);
      this.sync();
    };
  }

  private sync() {
    for (const [key, watch] of this.watches) {
      if (watch.lane.gatewayUrl !== this.source || (!this.background.has(key) && !this.mounted.has(key)))
        this.stop(watch);
    }
    if (!this.disposed && this.registration) {
      for (const lane of this.background.values()) this.ensure(lane);
      for (const { lane } of this.mounted.values()) if (lane.gatewayUrl === this.source) this.ensure(lane);
    }
  }

  private ensure(lane: Lane) {
    const key = keyOf(lane);
    if (this.watches.has(key)) return;
    const watch: Watch = {
      lane,
      id: crypto.randomUUID(),
      seq: 0,
      rows: EMPTY,
      incarnation: null,
      runtime: null,
      started: false,
      ready: false,
    };
    this.watches.set(key, watch);
    void this.registration!.then(
      async () => {
        if (this.watches.get(key) !== watch) return;
        watch.started = true;
        try {
          await this.ctx.backend.invoke("hook_requests_watch", { watchId: watch.id, ...lane });
        } catch {
          if (this.watches.get(key) === watch) this.stop(watch);
        } finally {
          watch.ready = true;
          if (this.watches.get(key) !== watch) this.unwatch(watch.id);
        }
      },
      () => {
        if (this.watches.get(key) === watch) this.stop(watch);
      },
    );
  }

  private unwatch(watchId: string) {
    void this.ctx.backend.invoke("hook_requests_unwatch", { watchId }).catch(() => {});
  }
  private stop(watch: Watch) {
    this.watches.delete(keyOf(watch.lane));
    this.clear(watch);
    if (watch.started && watch.ready) this.unwatch(watch.id);
  }
  private clear(watch: Watch) {
    watch.incarnation = null;
    watch.runtime = null;
    watch.seq = 0;
    this.publish(watch, EMPTY);
  }
  private reset(watch: Watch) {
    this.stop(watch);
    this.sync();
  }

  private publish(watch: Watch, rows: readonly LaneHookRequest[]) {
    if (rows === watch.rows) return;
    watch.rows = rows;
    if (rows.some((row) => row.state === "pending")) {
      watch.releaseAttention ??= reportLaneAttention(keyOf(watch.lane), "waiting");
    } else {
      watch.releaseAttention?.();
      watch.releaseAttention = undefined;
    }
    for (const listener of this.listeners) listener();
  }

  private settle(watch: Watch, receipt: HookSettlement) {
    const row = watch.rows.find((r) => r.requestId === receipt.requestId && r.state === "pending");
    if (!row) return;
    // Settlement receipts stay readable in the open lane. Never retain an unbounded history.
    const rows = watch.rows.map((r) => (r === row ? retired(row, receipt) : r));
    const recent = new Set(rows.filter((r) => r.state !== "pending").slice(-8));
    this.publish(
      watch,
      rows.filter((r) => r.state === "pending" || recent.has(r)),
    );
  }

  private receive(raw: unknown) {
    if (!object(raw) || !nonempty(raw.agentId) || !nonempty(raw.sessionId) || !nonempty(raw.gatewayUrl))
      return;
    const watch = this.watches.get(
      keyOf({ gatewayUrl: raw.gatewayUrl, agentId: raw.agentId, sessionId: raw.sessionId }),
    );
    if (!watch || !watch.started || raw.watchId !== watch.id) return;
    if (raw.kind === "disconnected") {
      this.clear(watch);
      return;
    }
    if (raw.kind === "closed") {
      this.reset(watch);
      return;
    }
    if (raw.kind !== "frame" || !object(raw.frame)) return;
    const f = raw.frame;
    if (
      f.agentId !== watch.lane.agentId ||
      f.sessionId !== watch.lane.sessionId ||
      !nonempty(f.streamIncarnation) ||
      !nonempty(f.runtimeId)
    )
      return;
    if (f.t === "acp.requests.snapshot") {
      if (watch.incarnation === f.streamIncarnation && watch.runtime === f.runtimeId) return;
      if (watch.incarnation !== null || f.seq !== 0 || !Array.isArray(f.items)) {
        this.reset(watch);
        return;
      }
      const items: LaneHookRequest[] = [];
      const seen = new Set<string>();
      for (const value of f.items) {
        const row = readHookRequest(value, watch.lane, f.runtimeId);
        if (!row || seen.has(row.requestId)) {
          this.reset(watch);
          return;
        }
        seen.add(row.requestId);
        items.push(row);
      }
      watch.incarnation = f.streamIncarnation;
      watch.runtime = f.runtimeId;
      this.publish(watch, items);
      return;
    }
    if (f.t !== "acp.request" && f.t !== "acp.request.settled") return;
    if (!watch.incarnation) return;
    if (
      watch.incarnation !== f.streamIncarnation ||
      watch.runtime !== f.runtimeId ||
      typeof f.seq !== "number" ||
      !Number.isSafeInteger(f.seq)
    ) {
      this.reset(watch);
      return;
    }
    if (f.seq <= watch.seq) return;
    if (f.seq !== watch.seq + 1) {
      this.reset(watch);
      return;
    }
    watch.seq = f.seq;
    if (f.t === "acp.request.settled") {
      const receipt = readSettlement(f);
      if (!receipt) {
        this.reset(watch);
        return;
      }
      this.settle(watch, receipt);
    } else {
      const row = readHookRequest(f, watch.lane, f.runtimeId);
      if (!row) {
        this.reset(watch);
        return;
      }
      if (!watch.rows.some((r) => r.requestId === row.requestId)) this.publish(watch, [...watch.rows, row]);
    }
  }

  async reply(row: LaneHookRequest, answer: HookRequestAnswer): Promise<void> {
    const watch = this.watches.get(keyOf(row));
    // Gateway receipts and stream events determine expiry even when the Lens clock differs.
    if (!watch || row.state !== "pending" || row.submitting || !watch.rows.includes(row)) {
      throw new Error("This request is no longer answerable.");
    }
    let body: HookRequestAnswer;
    if (row.method === "session/request_permission") {
      if (!("outcome" in answer)) throw new Error("Choose an offered permission option.");
      const outcome = answer.outcome;
      if (
        outcome.outcome !== "cancelled" &&
        (outcome.outcome !== "selected" || !row.options.some((o) => o.optionId === outcome.optionId))
      ) {
        throw new Error("Choose an offered permission option.");
      }
      body =
        outcome.outcome === "selected"
          ? { outcome: { outcome: "selected", optionId: outcome.optionId } }
          : { outcome: { outcome: "cancelled" } };
    } else {
      if (
        !("action" in answer) ||
        !["accept", "decline", "cancel"].includes(answer.action) ||
        (answer.content !== undefined &&
          (answer.action !== "accept" || row.mode !== "form" || !object(answer.content)))
      ) {
        throw new Error("Choose an offered response.");
      }
      body =
        answer.content === undefined
          ? { action: answer.action }
          : { action: answer.action, content: answer.content };
    }
    const sending = { ...row, submitting: true };
    this.publish(
      watch,
      watch.rows.map((r) => (r === row ? sending : r)),
    );
    try {
      const response = await this.ctx.backend.invoke<unknown>("hook_request_reply", {
        watchId: watch.id,
        ...watch.lane,
        runtimeId: row.runtimeId,
        requestId: row.requestId,
        method: row.method,
        ...body,
      });
      if (!watch.rows.includes(sending)) return;
      const receipt = readSettlement(response);
      if (!receipt || receipt.requestId !== row.requestId) throw new Error("Unconfirmed reply.");
      this.settle(watch, receipt);
    } catch {
      if (!watch.rows.includes(sending)) return;
      this.reset(watch);
      throw new Error("Could not confirm this response. Check the terminal or refreshed request.");
    }
  }

  dispose() {
    this.disposed = true;
    this.unsubscribe?.();
    this.mounted.clear();
    this.background.clear();
    for (const watch of this.watches.values()) this.stop(watch);
    this.listeners.clear();
  }
}
