import type { ExactAgentIdentity } from "./exactAgentSideChat";
import { reportLaneAttention } from "./laneAttention";
import { retiredFromAsk, type AsksLedger } from "./asksLane";
import { isLivePresence, isLocalityCompatibleRuntime, isWaitingPresence } from "./model";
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
  type LensRuleOffer,
  type RuleDispatchOutcome,
} from "./hookRequestTypes";

export type {
  LaneHookRequest,
  HookRequestAnswer,
  HookSettlement,
  PermissionOption,
  RuleDispatchOutcome,
} from "./hookRequestTypes";
type Lane = ExactAgentIdentity & { node?: string };
const EMPTY: readonly LaneHookRequest[] = [];
const AUTO_WATCH_HARNESSES = new Set(["agy", "claude"]);
type RosterMember = NexusSnapshot["members"][number];
const canWatchPresence = (presence: string) => isLivePresence(presence) || isWaitingPresence(presence);

/** Headed Codex runs an app-server whose approvals arrive as hook requests.
 * Headless Codex ACP approvals are brokered by AcpEngine, so a codex lane is
 * background-watched only with exact, current headed transport evidence. */
function backgroundEligible(
  member: RosterMember,
  runtimes: NexusSnapshot["runtimes"],
): member is RosterMember & { agentId: string } {
  if (!canWatchPresence(member.presence) || !member.agentId || !member.sessionId) return false;
  if (AUTO_WATCH_HARNESSES.has(member.agent)) return true;
  if (member.agent !== "codex") return false;
  return runtimes.some(
    (runtime) =>
      isLocalityCompatibleRuntime(member, runtime) &&
      runtime.agentId === member.agentId &&
      runtime.runtimeId === member.sessionId &&
      runtime.active === true &&
      canWatchPresence(runtime.presence) &&
      (runtime.transport === "codex-appserver" ||
        (runtime.transport === "pty" && runtime.harness === "codex")),
  );
}
const MAX_WATCHES = 64;
// One failure says nothing yet. It is tried again soon, then every ten seconds.
const FAILURES = 2;
const DISCONNECTS = 3;
const SOON_MS = 2_000;
const AGAIN_MS = 10_000;
const keyOf = (lane: Lane) => {
  const base = agentTerminalEndpoint("", lane).endpointId;
  return lane.node ? `${base}@${lane.node}` : base;
};
type Watch = {
  global?: boolean;
  lane: Lane;
  id: string;
  incarnation: string | null;
  runtime: string | null;
  seq: number;
  generation: number;
  rows: readonly LaneHookRequest[];
  releaseAttention?: ReturnType<typeof reportLaneAttention>;
  /** Connections lost in a row without the open requests in between. */
  missed?: number;
  hydrated?: boolean;
  started: boolean;
  ready: boolean;
  startPromise?: Promise<void>;
};

/** The page's event target, when this host has one (tests may stub `window`). */
function pageEvents(): Pick<EventTarget, "addEventListener" | "removeEventListener"> | undefined {
  const page = (globalThis as { window?: Partial<EventTarget> }).window;
  return page && typeof page.addEventListener === "function" && typeof page.removeEventListener === "function"
    ? (page as EventTarget)
    : undefined;
}

export type BridgeQuestionSource = {
  isActive(): boolean;
  readPending(): Promise<unknown[]>;
};

const BRIDGE_LIVE_WATCH_ID = "bridge-live";

function normalizeBridgePendingItem(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ...raw,
    watchId: nonempty(raw.watchId) ? raw.watchId : BRIDGE_LIVE_WATCH_ID,
    streamIncarnation: nonempty(raw.streamIncarnation) ? raw.streamIncarnation : BRIDGE_LIVE_WATCH_ID,
    offerSeq: typeof raw.offerSeq === "number" ? raw.offerSeq : 0,
  };
}

export class HookRequestStore {
  private readonly listeners = new Set<() => void>();
  private readonly mounted = new Map<string, { lane: Lane; refs: number }>();
  private readonly watches = new Map<string, Watch>();
  private readonly pendingUnwatches = new Set<Promise<void>>();
  private pending: readonly LaneHookRequest[] = EMPTY;
  private background = new Map<string, Lane>();
  private nextOfferInstance = 0;
  private source: string | null = null;
  private epoch: number | undefined;
  private disposed = false;
  private readonly unsubscribe?: () => void;
  private readonly registration?: Promise<void>;

  /** The last 64-watch cap report sent to the backend (B2). */
  private reportedCapacity: string | null = null;
  private authority = 0;
  private mode: "checking" | "global" | "legacy" = "checking";
  private reading?: Promise<void>;
  private invalidated = false;
  private denied = false;
  private failures = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private bridgeQuestionReply:
    | ((row: LaneHookRequest, body: HookRequestAnswer) => Promise<unknown> | null)
    | null = null;
  private bridgeQuestionSource: BridgeQuestionSource | null = null;
  /** B2: a reload or a closed window unwatches its backend watches, so
   * watches of a document that no longer exists never fill the 64-watch cap. */
  private readonly onPageHide = () => this.dispose();

  setBridgeQuestionReply(
    handler:
      | ((row: LaneHookRequest, body: HookRequestAnswer) => Promise<unknown> | null)
      | null,
  ): void {
    this.bridgeQuestionReply = handler;
  }

  setBridgeQuestionSource(source: BridgeQuestionSource | null): void {
    this.bridgeQuestionSource = source;
  }

  constructor(
    private readonly ctx: Pick<PluginContext, "events" | "backend"> & Partial<Pick<PluginContext, "fail">>,
    loadRoster?: () => Promise<void>,
    /** B2: the asks table, so a reloaded lane keeps its settled asks. */
    private readonly asks?: AsksLedger,
    private awaitListener = false,
  ) {
    pageEvents()?.addEventListener("pagehide", this.onPageHide);
    try {
      const off = ctx.events.on("hook-requests", (raw: unknown) => this.receive(raw));
      this.unsubscribe = off;
      this.registration = off?.ready;
      // A host without this event capability cannot safely start a request watch.
      void this.registration
        ?.then(() => {
          if (this.disposed) return;
          if (this.awaitListener) {
            this.awaitListener = false;
            if (this.source) void this.refreshPermissions();
          }
          return loadRoster?.();
        })
        .catch((err) => {
          console.warn("[lens.nexus] hook requests stream/roster failed:", err);
        });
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

  /** The open requests of this lane cannot be read now, so none shown does not mean that none is waiting. */
  unreadable(lane: Lane): boolean {
    if (!this.source || lane.gatewayUrl !== this.source) return false;
    const watch = this.watches.get(keyOf(lane));
    const failing = this.failures >= FAILURES;
    if (!watch || watch.global) return !lane.node && failing;
    const missed = watch.missed ?? 0;
    return missed >= DISCONNECTS || (missed > 0 && !watch.hydrated && !lane.node && failing);
  }

  getPendingSnapshot = (): readonly LaneHookRequest[] => this.pending;

  reconcile(snapshot: NexusSnapshot) {
    if (this.disposed) return;
    const { status, sourceEpoch, rosterEpoch } = snapshot;
    const source =
      !snapshot.hydratedFromCache && !snapshot.gatewayOffline &&
      status?.connected &&
      status.writeAuthenticated &&
      sourceEpoch !== undefined &&
      rosterEpoch === sourceEpoch
        ? status.gatewayUrl || null
        : null;
    if (source !== this.source || sourceEpoch !== this.epoch) {
      this.authority++;
      clearTimeout(this.retry);
      this.reading = undefined;
      this.mode = "checking";
      this.denied = false;
      this.failures = 0;
      this.source = source;
      this.epoch = sourceEpoch;
      for (const watch of this.watches.values()) this.stop(watch);
      if (source) void this.refreshPermissions();
    }
    this.background.clear();
    if (source && this.mode !== "global") {
      for (const member of snapshot.members) {
        if (!backgroundEligible(member, snapshot.runtimes)) continue;
        const node = member.node?.trim().toLowerCase() || undefined;
        const lane: Lane = {
          gatewayUrl: source,
          agentId: member.agentId,
          sessionId: member.sessionId,
          ...(node ? { node } : {}),
        };
        this.background.set(keyOf(lane), lane);
      }
    }
    this.sync();
  }

  /** The roster SSE key is an invalidation, not offer authority. Coalesce
   * bursts but never lose an invalidation that races a snapshot. */
  refreshPermissions(): Promise<void> {
    const source = this.source;
    if (!source || this.disposed || (this.awaitListener && !this.bridgeQuestionSource?.isActive())) return Promise.resolve();
    if (this.reading) {
      this.invalidated = true;
      return this.reading;
    }
    clearTimeout(this.retry);
    const generation = this.authority;
    const current = () => !this.disposed && generation === this.authority;
    const read = async () => {
      do {
        if (!current()) return;
        this.invalidated = false;
        try {
          let items: unknown[];
          if (this.bridgeQuestionSource?.isActive()) {
            const rawItems = await this.bridgeQuestionSource.readPending();
            if (!current()) return;
            items = rawItems.map((entry) =>
              object(entry) ? normalizeBridgePendingItem(entry) : entry,
            );
          } else {
            const result = await this.ctx.backend.invoke<unknown>("hook_requests_global", {gatewayUrl: source}, {read:true});
            if (!current()) return;
            if (!object(result) || !Array.isArray(result.items)) throw Error("No permissions snapshot");
            items = result.items;
          }
          this.mode = "global";
          this.denied = false;
          const failed = this.failures;
          this.failures = 0;
          this.background.clear();
          this.sync();
          this.applyPermissions(source, items);
          if (failed >= FAILURES) this.tell();
        } catch (error) {
          if (!current()) return;
          if (this.bridgeQuestionSource?.isActive()) {
            // Event-driven bridge mode: never fall back to legacy Gateway polling timers.
            return;
          }
          this.failures++;
          const message = object(error) ? String(error.message ?? "") : String(error);
          if (message.includes("permissions_forbidden") || /\b403\b/.test(message)) {
            this.mode = "global";
            this.background.clear();
            this.sync();
            if (!this.denied) {
              this.denied = true;
              this.ctx.fail?.("Load approval requests", new Error("Gateway denied access to approval requests (403)."));
            }
            for (const watch of this.watches.values()) if (watch.global) this.stop(watch);
          }
          if (this.mode === "checking") {
            this.mode = "legacy";
            this.sync();
          }
          // What is shown stays: that it cannot be read now does not mean that it was answered.
          if (this.failures === FAILURES) this.tell();
          if (!this.invalidated) {
            this.retry = setTimeout(() => void this.refreshPermissions(), this.failures < FAILURES ? SOON_MS : AGAIN_MS);
          }
        }
      } while (current() && this.invalidated);
    };
    this.reading = Promise.resolve().then(read).finally(() => {
      if (!current()) return;
      this.reading = undefined;
      if (this.invalidated) return this.refreshPermissions();
    });
    return this.reading;
  }

  private applyPermissions(gatewayUrl: string, items: unknown[]) {
    const grouped = new Map<string, LaneHookRequest[]>();
    for (const item of items) {
      if (!object(item) || !nonempty(item.agentId) || !nonempty(item.sessionId) ||
          !nonempty(item.runtimeId) || !nonempty(item.watchId) || item.node ||
          item.streamIncarnation !== item.watchId || item.offerSeq !== 0) continue;
      const lane = {gatewayUrl, agentId:item.agentId, sessionId:item.sessionId};
      const row = readHookRequest(item, lane, item.runtimeId, {
        streamIncarnation:item.watchId, offerSeq:0, offerInstance: ++this.nextOfferInstance,
      });
      if (!row) continue;
      const key = keyOf(lane);
      const rows = grouped.get(key) ?? [];
      if (!rows.some(r => r.requestId === row.requestId)) rows.push(row);
      grouped.set(key, rows);
    }
    for (const [key, watch] of this.watches) {
      if (watch.global && !grouped.has(key)) this.stop(watch);
    }
    for (const [key, incoming] of grouped) {
      const {agentId, sessionId} = incoming[0]!;
      const watch: Watch = this.watches.get(key) ?? {
        lane:{gatewayUrl, agentId, sessionId}, global:true, id:"", seq:0, generation:0,
        incarnation:null, runtime:null, rows:EMPTY, started:false, ready:true,
      };
      this.watches.set(key, watch);
      const rows = incoming.map(row => watch.rows.find(old =>
        old.requestId === row.requestId && old.runtimeId === row.runtimeId &&
        old.streamIncarnation === row.streamIncarnation) ?? row);
      if (rows.length !== watch.rows.length || rows.some((r,i) => r !== watch.rows[i])) this.publish(watch, rows);
    }
  }

  /** Apply a live `live.question` open permission/elicitation frame from the local bridge. */
  receiveBridgeOpen(gatewayUrl: string, rawItem: Record<string, unknown>): void {
    if (this.disposed || !gatewayUrl || !this.bridgeQuestionSource?.isActive()) return;
    const item = normalizeBridgePendingItem(rawItem);
    const agentId = nonempty(item.agentId) ? item.agentId : "";
    const sessionId = nonempty(item.sessionId) ? item.sessionId : "";
    const runtimeId = nonempty(item.runtimeId) ? item.runtimeId : sessionId;
    if (!agentId || !sessionId || !runtimeId) return;
    const lane: Lane = { gatewayUrl, agentId, sessionId };
    const watchId = nonempty(item.watchId) ? item.watchId : BRIDGE_LIVE_WATCH_ID;
    const row = readHookRequest(item, lane, runtimeId, {
      streamIncarnation: watchId,
      offerSeq: 0,
      offerInstance: ++this.nextOfferInstance,
    });
    if (!row) return;
    this.mode = "global";
    const key = keyOf(lane);
    const watch: Watch = this.watches.get(key) ?? {
      lane,
      global: true,
      id: "",
      seq: 0,
      generation: 0,
      incarnation: null,
      runtime: null,
      rows: EMPTY,
      started: false,
      ready: true,
    };
    this.watches.set(key, watch);
    const existingIdx = watch.rows.findIndex((r) => r.requestId === row.requestId);
    if (existingIdx >= 0) {
      const next = watch.rows.slice();
      next[existingIdx] = row;
      this.publish(watch, next);
    } else {
      this.publish(watch, [...watch.rows, row]);
    }
  }

  /** Apply a live `live.settled` frame from the local bridge to clear an open question/permission. */
  receiveBridgeSettled(
    gatewayUrl: string,
    sessionId: string | null,
    agentId: string | null,
    questionId: string | null,
    payload: Record<string, unknown>,
  ): void {
    if (this.disposed || !gatewayUrl || !this.bridgeQuestionSource?.isActive()) return;
    const requestId =
      questionId ?? (nonempty(payload.requestId) ? payload.requestId : null);
    if (!requestId) return;
    const rawState = nonempty(payload.state) ? payload.state : "";
    const fallbackState: HookSettlement["state"] =
      rawState === "expired" || rawState === "dismissed" || rawState === "delivery_unknown"
        ? rawState
        : "settled";
    const receipt: HookSettlement = readSettlement(payload) ?? {
      requestId,
      state: fallbackState,
      resolvedBy: nonempty(payload.resolvedBy) ? payload.resolvedBy : "lens",
      settledAtMs: typeof payload.settledAtMs === "number" ? payload.settledAtMs : Date.now(),
    };
    for (const watch of this.watches.values()) {
      if (!watch.global) continue;
      if (sessionId && watch.lane.sessionId !== sessionId) continue;
      if (agentId && watch.lane.agentId !== agentId) continue;
      const target = watch.rows.find((r) => r.requestId === requestId);
      if (!target) continue;
      this.settle(watch, receipt, {
        offerSeq: target.offerSeq,
        streamIncarnation: target.streamIncarnation,
        offerInstance: target.offerInstance,
      });
    }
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
    const allowed = new Map<string, Lane>();
    if (!this.disposed && this.source) {
      // Mounted lanes always take priority at the 64-watch capacity ceiling.
      for (const [key, { lane }] of this.mounted) {
        if (!lane.node && this.mode !== "legacy") continue;
        if (lane.gatewayUrl !== this.source) continue;
        if (allowed.size >= MAX_WATCHES) break;
        allowed.set(key, lane);
      }
      // Retain already-active background watches before starting newly eligible ones.
      for (const key of this.watches.keys()) {
        if (allowed.size >= MAX_WATCHES) break;
        if (allowed.has(key)) continue;
        const lane = this.background.get(key);
        if (lane && lane.gatewayUrl === this.source) allowed.set(key, lane);
      }
      for (const [key, lane] of this.background) {
        if (this.mode !== "legacy") continue;
        if (allowed.size >= MAX_WATCHES) break;
        if (allowed.has(key) || lane.gatewayUrl !== this.source) continue;
        allowed.set(key, lane);
      }
    }
    for (const [key, watch] of this.watches) {
      if (watch.global) continue;
      if (watch.lane.gatewayUrl !== this.source || !allowed.has(key)) this.stop(watch);
    }
    if (this.mode !== "checking") this.reportCapacity(allowed);
    if (!this.disposed && this.registration) {
      for (const lane of allowed.values()) this.ensure(lane);
    }
  }

  /** B2: lanes left unwatched at the 64-watch cap are reported to the
   * backend (a warning line and a lens.nexus/link value), once per change. */
  private reportCapacity(allowed: ReadonlyMap<string, Lane>) {
    if (this.disposed || !this.source || !this.registration || this.bridgeQuestionSource?.isActive()) return;
    const source = this.source;
    const capped: Lane[] = [];
    const seen = new Set<string>();
    for (const [key, { lane }] of this.mounted) {
      if (!lane.node && this.mode === "global") continue;
      if (lane.gatewayUrl !== source || allowed.has(key) || seen.has(key)) continue;
      seen.add(key);
      capped.push(lane);
    }
    for (const [key, lane] of this.background) {
      if (lane.gatewayUrl !== source || allowed.has(key) || seen.has(key)) continue;
      seen.add(key);
      capped.push(lane);
    }
    // The first reading of each window is always sent (null): it replaces a
    // stale value a previous window left on lens.nexus/link.
    const signature = `${source}|${[...seen].sort().join(",")}`;
    if (signature === this.reportedCapacity) return;
    this.reportedCapacity = signature;
    const report = {
      gatewayUrl: source,
      watched: allowed.size,
      capped: capped.map((lane) => ({
        agentId: lane.agentId,
        sessionId: lane.sessionId,
        ...(lane.node ? { node: lane.node } : {}),
      })),
    };
    void this.registration
      .then(() => {
        if (!this.disposed) return this.ctx.backend.invoke("hook_requests_capacity", report);
      })
      .catch((err) => {
        console.warn("[lens.nexus] hook_requests_capacity report failed:", err);
      });
  }

  private ensure(lane: Lane) {
    const key = keyOf(lane);
    if (this.watches.has(key)) return;
    const watch: Watch = {
      lane,
      id: crypto.randomUUID(),
      seq: 0,
      generation: 0,
      rows: EMPTY,
      incarnation: null,
      runtime: null,
      started: false,
      ready: false,
    };
    this.watches.set(key, watch);
    watch.startPromise = this.registration!.then(
      async () => {
        if (this.pendingUnwatches.size > 0) {
          await Promise.allSettled([...this.pendingUnwatches]);
        }
        if (this.watches.get(key) !== watch) return;
        watch.started = true;
        try {
          await this.ctx.backend.invoke("hook_requests_watch", { watchId: watch.id, ...lane }, { read: true });
        } catch {
          if (this.watches.get(key) === watch) this.stop(watch);
        } finally {
          watch.ready = true;
          if (this.watches.get(key) !== watch) {
            await this.unwatch(watch.id);
          }
        }
      },
      () => {
        if (this.watches.get(key) === watch) this.stop(watch);
      },
    );
  }

  /** the unwatch is an obligation the invoke seam keeps until it
   *  is sent (retried, never refused for waiting); it stays in
   *  pendingUnwatches until then, so a new watch starts only after it. */
  private unwatch(watchId: string): Promise<void> {
    const done = Promise.resolve(this.ctx.backend.invoke("hook_requests_unwatch", { watchId }, { cleanup: `hook_requests_unwatch:${watchId}` }))
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.pendingUnwatches.delete(done);
      });
    this.pendingUnwatches.add(done);
    return done;
  }
  private stop(watch: Watch) {
    this.watches.delete(keyOf(watch.lane));
    this.clear(watch);
    if (watch.started && watch.ready) {
      void this.unwatch(watch.id);
    } else if (watch.started && watch.startPromise) {
      const inflight = watch.startPromise
        .catch(() => undefined)
        .finally(() => {
          this.pendingUnwatches.delete(inflight);
        });
      this.pendingUnwatches.add(inflight);
    }
  }
  private detach(watch: Watch) {
    watch.generation++;
    watch.incarnation = null;
    watch.runtime = null;
    watch.seq = 0;
  }
  private clear(watch: Watch) {
    this.detach(watch);
    this.publish(watch, EMPTY);
  }
  /** What was asked stays on the screen until the next connection says what is open. Until then nothing can be answered. */
  private disconnected(watch: Watch) {
    this.detach(watch);
    watch.missed = (watch.missed ?? 0) + 1;
    if (watch.rows.some((row) => row.submitting)) {
      this.publish(watch, watch.rows.map((row) => (row.submitting ? { ...row, submitting: false } : row)));
    }
    this.tell();
  }
  private reset(watch: Watch) {
    this.stop(watch);
    this.sync();
  }

  private publish(watch: Watch, rows: readonly LaneHookRequest[]) {
    if (rows === watch.rows) return;
    watch.rows = rows;
    const pending = [...this.watches.values()]
      .flatMap((current) => current.rows.filter((row) => row.state === "pending"))
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
    if (pending.length !== this.pending.length || pending.some((row, i) => row !== this.pending[i])) {
      this.pending = pending.length ? pending : EMPTY;
    }
    const waitingCount = rows.filter((row) => row.state === "pending").length;
    if (waitingCount) {
      if (watch.releaseAttention) watch.releaseAttention.updateCount(waitingCount);
      else watch.releaseAttention = reportLaneAttention(keyOf(watch.lane), "waiting", waitingCount);
    } else {
      watch.releaseAttention?.();
      watch.releaseAttention = undefined;
    }
    this.tell();
  }

  private tell() {
    for (const listener of this.listeners) listener();
  }

  private settle(
    watch: Watch,
    receipt: HookSettlement,
    proof?: {
      offerSeq: number;
      streamIncarnation?: string;
      offerInstance?: number;
      optionId?: string;
      approvalRuleId?: string;
    },
  ): boolean {
    const row = watch.rows.find((candidate) => candidate.requestId === receipt.requestId);
    if (
      !row ||
      (proof &&
        (row.offerSeq !== proof.offerSeq ||
          (proof.streamIncarnation !== undefined && row.streamIncarnation !== proof.streamIncarnation) ||
          (proof.offerInstance !== undefined && row.offerInstance !== proof.offerInstance)))
    )
      return false;
    const approvalRuleId = proof?.approvalRuleId;
    // The stream may have published this same winning receipt before HTTP confirmed the applied rule.
    if (row.state !== "pending") {
      const optionId = proof?.optionId ?? receipt.selectedOptionId;
      if (
        row.state !== receipt.state ||
        row.resolvedBy !== receipt.resolvedBy ||
        row.settledAtMs !== receipt.settledAtMs ||
        (row.selectedOptionId && optionId && row.selectedOptionId !== optionId)
      )
        return false;
      if (approvalRuleId && !row.approvalRuleId) {
        this.publish(
          watch,
          watch.rows.map((candidate) => (candidate === row ? { ...row, approvalRuleId } : candidate)),
        );
      }
      return true;
    }
    // Settlement receipts stay readable in the open lane. Never retain an unbounded history.
    const rows = watch.rows.map((candidate) =>
      candidate === row ? { ...retired(row, receipt), approvalRuleId } : candidate,
    );
    const recent = new Set(rows.filter((r) => r.state !== "pending").slice(-8));
    this.publish(
      watch,
      rows.filter((r) => r.state === "pending" || recent.has(r)),
    );
    return true;
  }

  private receive(raw: unknown) {
    if (!object(raw) || !nonempty(raw.agentId) || !nonempty(raw.sessionId) || !nonempty(raw.gatewayUrl))
      return;
    const rawNode = typeof raw.node === "string" && raw.node.trim() ? raw.node.trim().toLowerCase() : undefined;
    const watch = this.watches.get(
      keyOf({
        gatewayUrl: raw.gatewayUrl,
        agentId: raw.agentId,
        sessionId: raw.sessionId,
        ...(rawNode ? { node: rawNode } : {}),
      }),
    );
    if (!watch || !watch.started || raw.watchId !== watch.id) return;
    if (raw.kind === "disconnected") {
      this.disconnected(watch);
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
        const row = readHookRequest(value, watch.lane, f.runtimeId, {
          streamIncarnation: f.streamIncarnation,
          offerSeq: 0,
          offerInstance: ++this.nextOfferInstance,
        });
        if (!row || seen.has(row.requestId)) {
          this.reset(watch);
          return;
        }
        seen.add(row.requestId);
        items.push(row);
      }
      watch.incarnation = f.streamIncarnation;
      watch.runtime = f.runtimeId;
      watch.missed = 0;
      watch.hydrated = true;
      // Rows of the connection before are replaced by what is open now.
      watch.rows = watch.rows.filter((row) => row.state !== "pending" && row.streamIncarnation === f.streamIncarnation);
      this.publish(watch, [...this.restoredSettled(watch, seen), ...items]);
      for (const row of items) this.tryRule(watch, row);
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
      const row = readHookRequest(f, watch.lane, f.runtimeId, {
        streamIncarnation: f.streamIncarnation,
        offerSeq: f.seq,
        offerInstance: ++this.nextOfferInstance,
      });
      if (!row) {
        this.reset(watch);
        return;
      }
      if (!watch.rows.some((candidate) => candidate.requestId === row.requestId)) {
        this.publish(watch, [...watch.rows, row]);
        this.tryRule(watch, row);
      }
    }
  }

  /** Settled asks the table still holds for this lane, as scrubbed rows. */
  private restoredSettled(watch: Watch, open: ReadonlySet<string>): LaneHookRequest[] {
    if (!this.asks) return [];
    const kept = new Set(watch.rows.map((row) => row.requestId));
    const rows: LaneHookRequest[] = [];
    for (const record of this.asks.settledFor(watch.lane)) {
      if (open.has(record.requestId) || kept.has(record.requestId)) continue;
      const row = retiredFromAsk(record, watch.lane);
      if (row) rows.push(row);
    }
    return rows;
  }

  private tryRule(watch: Watch, row: LaneHookRequest) {
    if (row.method === "session/request_permission" && row.ruleOffer && watch.rows.includes(row)) {
      void this.dispatchRule(watch, row, row.ruleOffer, false);
    }
  }

  async alwaysAllow(row: LaneHookRequest): Promise<RuleDispatchOutcome> {
    const watch = this.watches.get(keyOf(row));
    if (
      !watch ||
      !watch.rows.includes(row) ||
      row.state !== "pending" ||
      row.submitting ||
      row.method !== "session/request_permission" ||
      !row.ruleOffer
    ) {
      throw new Error("This request is no longer eligible for an approval rule.");
    }
    const sending = { ...row, submitting: true };
    this.publish(
      watch,
      watch.rows.map((candidate) => (candidate === row ? sending : candidate)),
    );
    try {
      return await this.dispatchRule(watch, sending, row.ruleOffer, true);
    } finally {
      if (watch.rows.includes(sending)) {
        this.publish(
          watch,
          watch.rows.map((candidate) =>
            candidate === sending ? { ...sending, submitting: false } : candidate,
          ),
        );
      }
    }
  }

  private async dispatchRule(
    watch: Watch,
    row: LaneHookRequest,
    offer: LensRuleOffer,
    create: boolean,
  ): Promise<RuleDispatchOutcome> {
    const generation = watch.generation;
    const unknown = { status: "delivery_unknown", ruleSaved: false } as const;
    let result: unknown;
    try {
      result = await this.ctx.backend.invoke(create ? "hook_request_always_allow" : "hook_request_try_rule", {
        watchId: watch.id,
        ...watch.lane,
        runtimeId: row.runtimeId,
        requestId: row.requestId,
        streamIncarnation: row.streamIncarnation,
        offerSeq: row.offerSeq,
        actionDigest: offer.actionDigest,
      });
    } catch {
      // The send may already have reached the Gateway. Never retry on an uncertain response.
      return unknown;
    }
    if (watch.generation !== generation || this.watches.get(keyOf(watch.lane)) !== watch) {
      return { status: "unavailable", ruleSaved: false };
    }
    if (!object(result)) return unknown;
    const { status } = result;
    if (
      status === "no_match" ||
      status === "busy" ||
      status === "unavailable" ||
      status === "delivery_unknown"
    ) {
      return { status, ruleSaved: false };
    }
    if (status !== "answered" && status !== "already_settled") return unknown;
    const receipt = readSettlement(result.receipt);
    if (!receipt || receipt.requestId !== row.requestId) return unknown;
    if (
      status === "answered" &&
      (receipt.state !== "settled" ||
        receipt.resolvedBy !== "lens" ||
        (receipt.selectedOptionId !== undefined && receipt.selectedOptionId !== offer.onceOptionId))
    )
      return unknown;
    const ruleId = status === "answered" && nonempty(result.ruleId) ? result.ruleId : undefined;
    const corroborated = this.settle(watch, receipt, {
      offerSeq: row.offerSeq,
      optionId: status === "answered" ? offer.onceOptionId : undefined,
      approvalRuleId: create ? undefined : ruleId,
    });
    if (!corroborated) return unknown;
    const ruleSaved = create && ruleId !== undefined && result.ruleSaved === true;
    return { status, ruleSaved, ruleId: ruleSaved || !create ? ruleId : undefined };
  }

  async reply(row: LaneHookRequest, answer: HookRequestAnswer): Promise<HookSettlement | null> {
    const watch = this.watches.get(keyOf(row));
    // Gateway receipts and stream events determine expiry even when the Lens clock differs.
    if (
      !watch ||
      row.state !== "pending" ||
      row.submitting ||
      !watch.rows.includes(row) ||
      (!watch.global && (watch.incarnation !== row.streamIncarnation ||
      watch.runtime !== row.runtimeId))
    ) {
      throw new Error("This request is no longer answerable.");
    }
    let body: HookRequestAnswer;
    if (row.method === "session/request_permission") {
      if (!("outcome" in answer)) throw new Error("Choose an offered permission option.");
      const outcome = answer.outcome;
      if (
        outcome.outcome !== "cancelled" &&
        (outcome.outcome !== "selected" ||
          !row.options.some((o) => o.optionId === outcome.optionId && o.kind !== "allow_always"))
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
    const generation = watch.generation;
    const sending = { ...row, submitting: true };
    const isSameWatch = () =>
      this.watches.get(keyOf(row)) === watch &&
      watch.generation === generation &&
      (watch.global || (watch.incarnation === row.streamIncarnation &&
      watch.runtime === row.runtimeId));
    const isSameLiveOffer = () => isSameWatch() && watch.rows.includes(sending);
    const hasSameOffer = () =>
      isSameWatch() &&
      watch.rows.some(
        (candidate) =>
          candidate.requestId === row.requestId &&
          candidate.offerSeq === row.offerSeq &&
          candidate.streamIncarnation === row.streamIncarnation &&
          candidate.offerInstance === row.offerInstance,
      );
    this.publish(
      watch,
      watch.rows.map((r) => (r === row ? sending : r)),
    );
    try {
      const bridgePromise =
        !watch.lane.node && this.bridgeQuestionReply
          ? this.bridgeQuestionReply(row, body)
          : null;
      const response = bridgePromise
        ? await bridgePromise
        : await this.ctx.backend.invoke<unknown>("hook_request_reply", {
            watchId: watch.global ? row.streamIncarnation : watch.id,
            ...watch.lane,
            runtimeId: row.runtimeId,
            requestId: row.requestId,
            streamIncarnation: row.streamIncarnation,
            offerSeq: row.offerSeq,
            method: row.method,
            ...body,
          });
      if (!hasSameOffer()) return null;
      const receipt = readSettlement(response);
      if (!receipt || receipt.requestId !== row.requestId) throw new Error("Unconfirmed reply.");
      const corroborated = this.settle(watch, receipt, {
        offerSeq: row.offerSeq,
        streamIncarnation: row.streamIncarnation,
        offerInstance: row.offerInstance,
      });
      return corroborated ? receipt : null;
    } catch {
      if (!isSameLiveOffer()) return null;
      if (watch.global) {
        this.stop(watch);
        void this.refreshPermissions();
      } else this.reset(watch);
      throw new Error("Could not confirm this response. Check the terminal or refreshed request.");
    }
  }

  dispose() {
    pageEvents()?.removeEventListener("pagehide", this.onPageHide);
    this.disposed = true;
    clearTimeout(this.retry);
    this.unsubscribe?.();
    this.mounted.clear();
    this.background.clear();
    for (const watch of this.watches.values()) this.stop(watch);
    this.listeners.clear();
  }
}
