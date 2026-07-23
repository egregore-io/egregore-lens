// NexusUi — the plugin's shared runtime: store + navigation + identity +
// conversation data. Everything reaches the kernel exclusively through the
// frozen ctx.
import type { ChatPaneBinding, PluginContext } from "./plugin-api";
import { NexusStore } from "./store";
import { nexusPaneContextFromParams } from "./nexusPaneContext";
import type { PendingMessage } from "@/ports/chat/ChatPort";
import {
  NexusSessionStreamStore,
  rowIdentity,
  type NexusQueueCommand,
  type NexusQueueState,
  type NexusRedirectMode,
  type NexusSessionStreamMutation,
  type NexusStreamCursor,
  type NexusStreamRow,
  type NexusTranscriptPageMeta,
} from "./sessionStreamStore";
import { isLivePresence, type NexusMember } from "./model";
import {
  EMPTY_SESSION_MODEL_SNAPSHOT,
  NexusSessionModelState,
  type DesiredSessionModelSelection,
  type FrozenSessionModelPrompt,
  type NexusTerminalCommandReceipt,
  type SessionModelBinding,
  type SessionModelSnapshot,
} from "./sessionModelState";

const LIFECYCLE_REFRESH_ATTEMPTS = 5;
const LIFECYCLE_REFRESH_DELAY_MS = 200;

/** "dm" is the SYNTHETIC DM THREAD: the full two-way DM lane with one peer,
 * rendered like a channel (Owner, 2026-07-05). */
export type ConversationMode = "thread" | "session" | "dm";

export type NexusSessionLaneAuthority = Readonly<{
  agentId: string;
  sessionId: string;
}>;

export type NexusConversationIdentity = Readonly<{
  chatId: string;
  sessionId: string;
  surfaceId: string;
  agentId?: string;
}>;

export function deriveNexusConversationIdentity(input: {
  mode: ConversationMode;
  target: string;
  gateway?: string;
  agentId?: string;
  sessionId?: string;
}): NexusConversationIdentity | null {
  const target = input.target.trim();
  if (!target) return null;
  if (input.mode !== "session") {
    return {
      chatId: `nexus:${input.mode}:${target}`,
      sessionId: `nexus:${target}`,
      surfaceId: `nexus-conversation:${target}`,
    };
  }
  const gateway = input.gateway?.trim() ?? "";
  const agentId = input.agentId?.trim() ?? "";
  const sessionId = input.sessionId?.trim() ?? "";
  const hasExactPart = Boolean(gateway || agentId || sessionId);
  if (!hasExactPart) {
    return {
      chatId: `nexus:session:${target}`,
      sessionId: `nexus:${target}`,
      surfaceId: `nexus-conversation:${target}`,
    };
  }
  if (!gateway || !agentId || !sessionId) return null;
  const lane = sessionModelBindingKey({ gateway, agentId, sessionId });
  return {
    chatId: `nexus:session:v1:${lane}`,
    sessionId,
    agentId,
    surfaceId: `nexus-conversation:v1:${lane}`,
  };
}

type NexusActiveLane = Readonly<{
  mode: ConversationMode;
  target: string;
  agentId?: string;
  sessionId?: string;
}>;

/** One bus message resolved by id (read_message verb) — the data behind the
 * opened nexus tool chip's envelope. */
export type NexusResolvedMessage = {
  id: string;
  from: string | null;
  scope: string | null;
  thread: string | null;
  body: string;
  createdAt: number | null;
};

/** Tool-call payload on a session row (AG-UI TOOL_CALL_* via observe_tail). */
export type NexusObserveToolCall = {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
};

type HistoryRow = {
  key: string;
  messageId?: string | null;
  author: string;
  authorKind: string;
  sessionId: string | null;
  mine: boolean;
  when: number;
  summary?: string | null;
  body: string;
  presence?: string | null;
  currentWork?: string | null;
  model?: string | null;
  replies?: NexusReplyInfo | null;
  tool?: NexusObserveToolCall | null;
};

type NexusTranscriptPageWire = {
  events: NexusStreamRow[];
  total?: number;
  has_before?: boolean;
  has_after?: boolean;
  cursors?: {
    before?: { row_id?: string; seq?: number | null } | null;
    after?: { row_id?: string; seq?: number | null } | null;
  };
  head?: { root_id?: string | null; revision?: number | null } | null;
};

export type NexusReplyInfo = {
  count: number;
  repliers: readonly string[];
  lastAt: number | null;
};

type OpenSideChatOptions = {
  placement?: "tab" | "split";
};

// -- structured commands (SPEC-ws-full-command-access v1) --------------------

export type NexusCommandParam = {
  name: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
  enum?: readonly string[] | null;
};

export type NexusCommandDescriptor = {
  name: string;
  class: "gateway" | "harness";
  title?: string | null;
  description?: string | null;
  invocation: "structured" | "input-passthrough";
  needsTurn?: boolean;
  args: readonly NexusCommandParam[];
};

export type NexusCommandCatalog = {
  harness: string | null;
  catalogVersion: string;
  commands: readonly NexusCommandDescriptor[];
};

export type ComposerRoute =
  | { kind: "input" }
  | { kind: "command"; name: string; args: Record<string, string> };

type NexusQueueReceipt = {
  commandId: string;
  clientMessageId?: string | null;
  sessionId?: string | null;
  state: Exclude<NexusQueueState, "saving">;
  revision: number;
  seq: number;
};

/**
 * One-path determinism for composer text (spec §4/§13.6): slash text whose
 * first token is a structured catalog command with a clean positional
 * arg mapping goes out as ONE `command` envelope; everything else — no
 * catalog yet, unknown token, passthrough command, unmappable args — goes
 * out as ONE plain input for the harness to interpret. Never both.
 */
export function routeComposerText(
  catalog: NexusCommandCatalog | null | undefined,
  body: string,
): ComposerRoute {
  if (!body.startsWith("/") || !catalog) return { kind: "input" };
  const tokens = body.trim().split(/\s+/);
  const name = tokens[0]?.slice(1);
  if (!name) return { kind: "input" };
  const descriptor = catalog.commands.find(
    (command) => command.name === name && command.invocation === "structured",
  );
  if (!descriptor) return { kind: "input" };
  const values = tokens.slice(1);
  // Conservative mapping: more tokens than params, a non-string param, or a
  // missing required param → passthrough (the harness gives its own UX,
  // e.g. a bare /model opens claude's picker).
  if (values.length > descriptor.args.length) return { kind: "input" };
  if (descriptor.args.some((param) => param.type !== "string")) {
    return { kind: "input" };
  }
  const args: Record<string, string> = {};
  descriptor.args.forEach((param, index) => {
    const value = values[index];
    if (value !== undefined) args[param.name] = value;
  });
  const missingRequired = descriptor.args.some(
    (param) => param.required && args[param.name] === undefined,
  );
  if (missingRequired) return { kind: "input" };
  return { kind: "command", name, args };
}

const IDENTITY_KEY = "identity";
const ARCHIVED_THREADS_KEY = "archivedThreads";

export class NexusUi {
  readonly store: NexusStore;
  readonly sessionStream: NexusSessionStreamStore;
  readonly sessionModels = new NexusSessionModelState();
  private identityListeners = new Set<() => void>();
  private archiveListeners = new Set<() => void>();
  private messageCache = new Map<string, NexusResolvedMessage>();
  private messageInFlight = new Set<string>();
  private messageFailed = new Set<string>();
  private eventUnsubscribers: (() => void)[] = [];
  private sessionBootstraps = new Map<
    string,
    { generation: number; promise: Promise<void> }
  >();
  private sessionPactGenerations = new Map<string, number>();
  private sessionBindings = new Map<string, string>();
  private sessionModelBindings = new Map<string, SessionModelBinding>();
  private sessionModelCatalogRequests = new Map<string, number>();
  private sessionModelCatalogRequestCounter = 0;
  private sessionObserverRefs = new Map<
    string,
    {
      target: string;
      sessionId: string | null;
      authority?: NexusSessionLaneAuthority;
      gateway?: string;
      count: number;
    }
  >();
  private sessionPageLoads = new Map<
    string,
    { generation: number; cursor: string; promise: Promise<void> }
  >();
  private sessionDeltaLoads = new Map<
    string,
    { generation: number; cursor: string; promise: Promise<void> }
  >();
  private blockedSessionBeforeCursors = new Map<string, Set<string>>();
  private pendingSessionMutations: NexusSessionStreamMutation[] = [];
  private sessionMutationFlush: number | null = null;

  constructor(readonly ctx: PluginContext) {
    this.store = new NexusStore(ctx);
    this.sessionStream = new NexusSessionStreamStore((receipt) =>
      this.acceptSessionModelReceipt(receipt),
    );
    const unsubscribeStore = this.store.subscribe(() => {
      this.pruneSessionModelBindings();
      const targets = new Set(this.sessionBindings.keys());
      for (const target of targets) this.reconcileSessionModelBinding(target);
    });
    this.eventUnsubscribers.push(unsubscribeStore);
    // The generic bus lane: the backend bridges every subscribed reserved
    // sys.* developer event onto the "fleet" stream once the first members
    // read runs; the store routes by kind (agent_lifecycle = rail presence).
    const unsubscribeFleet = ctx.events.on("fleet", (event) =>
      this.store.applyBusEvent(
        event as {
          kind?: string;
          lifecycle?: string;
          sessionId?: string;
          currentWork?: string | null;
          data?: { presence?: string };
        },
      ),
    );
    if (typeof unsubscribeFleet === "function") {
      this.eventUnsubscribers.push(unsubscribeFleet);
    }
    const unsubscribeSessionStream = ctx.events.on<NexusSessionStreamMutation>(
      "session-stream",
      (mutation) => {
        this.pendingSessionMutations.push(mutation);
        if (this.sessionMutationFlush !== null) return;
        this.sessionMutationFlush = window.setTimeout(
          () => this.flushSessionMutations(),
          16,
        );
      },
    );
    if (typeof unsubscribeSessionStream === "function") {
      this.eventUnsubscribers.push(unsubscribeSessionStream);
    }
    const unsubscribePact = ctx.events.on<{ session?: string }>(
      "pact",
      (event) => {
        const session = event?.session;
        if (!session) return;
        const retained = [
          ...new Map(
            [...this.sessionObserverRefs.values()]
              .filter((entry) => entry.target === session)
              .map((entry) => [
                this.sessionLaneKey(entry.target, entry.authority),
                entry,
              ]),
          ).values(),
        ];
        const lanes =
          retained.length > 0
            ? retained
            : [{ target: session, sessionId: null, count: 0 }];
        for (const lane of lanes) {
          const key = this.sessionLaneKey(lane.target, lane.authority);
          const shouldRefresh =
            this.sessionBootstraps.has(key) ||
            this.sessionStream.getSnapshot(key).rows.size > 0;
          this.sessionPactGenerations.set(
            key,
            (this.sessionPactGenerations.get(key) ?? 0) + 1,
          );
          if (shouldRefresh) {
            void this.refreshSessionDelta(lane.target, lane.authority).catch(
              (error) =>
                this.ctx.fail(`nexus.session_transcript(${session})`, error),
            );
          }
        }
      },
    );
    if (typeof unsubscribePact === "function") {
      this.eventUnsubscribers.push(unsubscribePact);
    }
  }

  dispose(): void {
    if (this.sessionMutationFlush !== null) {
      window.clearTimeout(this.sessionMutationFlush);
      this.sessionMutationFlush = null;
    }
    this.pendingSessionMutations = [];
    for (const unsubscribe of this.eventUnsubscribers.splice(0)) unsubscribe();
    this.sessionBootstraps.clear();
    this.sessionPactGenerations.clear();
    this.sessionBindings.clear();
    this.sessionModelBindings.clear();
    this.sessionModelCatalogRequests.clear();
    this.sessionModelCatalogRequestCounter = 0;
    this.sessionModels.clear();
    this.sessionObserverRefs.clear();
    this.sessionPageLoads.clear();
    this.sessionDeltaLoads.clear();
    this.blockedSessionBeforeCursors.clear();
  }

  private flushSessionMutations(): void {
    this.sessionMutationFlush = null;
    const mutations = this.pendingSessionMutations.splice(0);
    const routed = mutations
      .map((mutation) => this.bindIncomingSessionMutation(mutation))
      .filter(
        (mutation): mutation is NexusSessionStreamMutation => mutation !== null,
      );
    this.sessionStream.applyBatch(routed);
    for (const mutation of routed) {
      if (mutation.op === "input_error" && typeof mutation.error === "string") {
        this.ctx.fail(
          `nexus.send(${mutation.session})`,
          new Error(mutation.error),
        );
      }
    }
  }

  sessionLaneKey(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): string {
    const exact = normalizeSessionLaneAuthority(authority);
    if (!exact) return target;
    const gateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    return sessionModelBindingKey({
      gateway,
      agentId: exact.agentId,
      sessionId: exact.sessionId,
    });
  }

  resolveConversationIdentity(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): NexusConversationIdentity | null {
    if (mode !== "session") {
      return deriveNexusConversationIdentity({ mode, target });
    }
    const exact =
      authority === undefined ? null : normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) return null;
    const gateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    if (!gateway) return null;
    const member = exact ? null : this.memberForAgent(target);
    const agentId = exact?.agentId ?? member?.agentId?.trim() ?? "";
    const sessionId = exact?.sessionId ?? member?.sessionId?.trim() ?? "";
    if (!agentId || !sessionId) return null;
    return deriveNexusConversationIdentity({
      mode,
      target,
      gateway,
      agentId,
      sessionId,
    });
  }

  private bindIncomingSessionMutation(
    mutation: NexusSessionStreamMutation,
  ): NexusSessionStreamMutation | null {
    const gateway = mutation.gateway?.trim() ?? "";
    const agentId = mutation.agentId?.trim() ?? "";
    const sessionId = mutation.runtimeSessionId?.trim() ?? "";
    if (!gateway && !agentId) return mutation;
    if (!gateway || !agentId || !sessionId) return null;
    const currentGateway =
      this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    if (gateway !== currentGateway) return null;
    const member = this.memberForAgent(mutation.session, {
      agentId,
      sessionId,
    });
    if (!member) return null;
    return {
      ...mutation,
      laneKey: sessionModelBindingKey({ gateway, agentId, sessionId }),
    };
  }

  /** React glue: surfaces re-render when the operator identity changes
   * (wizard completes). needsFirstBoot() reads storage, which is not
   * otherwise reactive. */
  onIdentityChange(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => this.identityListeners.delete(listener);
  }

  private notifyIdentity(): void {
    for (const listener of this.identityListeners) listener();
  }

  onArchiveChange(listener: () => void): () => void {
    this.archiveListeners.add(listener);
    return () => this.archiveListeners.delete(listener);
  }

  private notifyArchive(): void {
    for (const listener of this.archiveListeners) listener();
  }

  // -- navigation (canonical only) ----------------------------------------
  // -- active lane (feeds the thread inspector's TI-2 thread scoping) -------
  private lane: NexusActiveLane | null = null;
  private laneListeners = new Set<() => void>();

  activeLane(): NexusActiveLane | null {
    return this.lane;
  }

  onLaneChange(listener: () => void): () => void {
    this.laneListeners.add(listener);
    return () => this.laneListeners.delete(listener);
  }

  private setLane(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const exact =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    this.lane = {
      mode,
      target,
      ...(exact ? { agentId: exact.agentId, sessionId: exact.sessionId } : {}),
    };
    for (const listener of this.laneListeners) listener();
  }

  /** Mount-scoped lane ownership: the conversation surface claims its lane
   * while rendered and releases it on unmount. Without this, `lane` was
   * write-only-forever state — stale values hijacked the ⓘ gesture and
   * scoped the members pane to threads no longer on screen. */
  claimLane(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    // Session bind is the catalog moment (spec §13.6): warm the command
    // catalog so slash routing is catalog-driven by the first send.
    if (mode === "session") this.ensureCommandCatalog(target);
    const exact =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    if (sameActiveLane(this.lane, mode, target, exact)) return;
    this.setLane(mode, target, exact ?? undefined);
  }

  releaseLane(
    mode: ConversationMode,
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const exact =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    if (!sameActiveLane(this.lane, mode, target, exact)) return;
    this.lane = null;
    for (const listener of this.laneListeners) listener();
  }

  /** Keep one backend observer per mounted runtime lane, including side chat. */
  retainSessionObserver(
    target: string,
    sessionId: string | null,
    authority?: NexusSessionLaneAuthority,
  ): () => void {
    const exact = normalizeSessionLaneAuthority(authority);
    const gateway =
      this.store.getSnapshot().status?.gatewayUrl?.trim() || undefined;
    const key = exact
      ? this.sessionLaneKey(target, exact)
      : sessionObserverKey(target, sessionId);
    const current = this.sessionObserverRefs.get(key);
    if (current) current.count += 1;
    else {
      this.sessionObserverRefs.set(key, {
        target,
        sessionId,
        ...(exact ? { authority: exact } : {}),
        ...(gateway ? { gateway } : {}),
        count: 1,
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const retained = this.sessionObserverRefs.get(key);
      if (!retained) return;
      retained.count = Math.max(0, retained.count - 1);
      queueMicrotask(() => {
        const pending = this.sessionObserverRefs.get(key);
        if (!pending || pending.count > 0) return;
        this.sessionObserverRefs.delete(key);
        this.discardSessionModelBinding(
          pending.target,
          pending.sessionId,
          pending.authority,
          pending.gateway,
        );
        void this.ctx.backend
          .invoke("observe_stop", {
            name: pending.target,
            ...(pending.authority
              ? { agentId: pending.authority.agentId }
              : {}),
            ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
            ...(pending.gateway ? { gateway: pending.gateway } : {}),
          })
          .catch((error) =>
            this.ctx.fail(`nexus.observe_stop(${pending.target})`, error),
          );
      });
    };
  }

  openConversation(
    mode: ConversationMode,
    target: string | undefined,
    authority?: NexusSessionLaneAuthority,
  ): void {
    if (!target) return;
    const sessionAuthority =
      mode === "session" ? normalizeSessionLaneAuthority(authority) : null;
    this.setLane(mode, target, sessionAuthority ?? undefined);
    const params = {
      mode,
      target,
      ...(sessionAuthority
        ? {
            agentId: sessionAuthority.agentId,
            sessionId: sessionAuthority.sessionId,
          }
        : {}),
    };
    // BOTH modes render bare (one header layer = the app-header). The title
    // shows in the app-header via placement.title — # for channels, plain for
    // agent lanes. No ownsHeader: the surface owns no header.
    this.ctx.nav.openSurface(
      "nexus-conversation",
      params,
      { title: conversationTitle(mode, target) },
      // C16 source context: derived from THIS call's own {mode,target} params.
      // Must NOT read this.lane/this.activeLane()/activeSession even though they
      // are in scope here (Bianca B4 rider) — params-only.
      nexusPaneContextFromParams(params),
    );
  }

  openArchivedThreads(): void {
    this.ctx.nav.openSurface(
      "nexus-archived-threads",
      {},
      { title: "Archived threads" },
    );
  }

  archivedThreadNames(): ReadonlySet<string> {
    const raw = this.ctx.storage.get<unknown>(ARCHIVED_THREADS_KEY, []);
    if (!Array.isArray(raw)) return new Set();
    return new Set(
      raw
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim().replace(/^#+\s*/, ""))
        .filter(Boolean),
    );
  }

  async archiveThread(name: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    await this.writeArchivedThreadNames(
      new Set([...this.archivedThreadNames(), clean]),
    );
  }

  async unarchiveThread(name: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    const next = new Set(this.archivedThreadNames());
    next.delete(clean);
    await this.writeArchivedThreadNames(next);
  }

  async removeArchivedThreadRecord(name: string): Promise<void> {
    await this.unarchiveThread(name);
  }

  private async writeArchivedThreadNames(
    names: ReadonlySet<string>,
  ): Promise<void> {
    await this.ctx.storage.set(ARCHIVED_THREADS_KEY, [...names].sort());
    this.notifyArchive();
  }

  // -- identity (first-boot wizard seam) ------------------------------------
  identityName(): string {
    return (
      this.ctx.storage.get<{ name: string } | null>(IDENTITY_KEY, null)?.name ??
      "operator"
    );
  }

  needsFirstBoot(): boolean {
    return (
      this.ctx.storage.get<{ name: string } | null>(IDENTITY_KEY, null) === null
    );
  }

  /** Session-scoped wizard dismissal (the [x]): nexus stays signed-out and
   * its own surfaces keep offering sign-in, but the modal must never hold
   * the rest of the app hostage (Owner, 2026-07-05). Not persisted — a fresh
   * app run re-offers the wizard. */
  private firstBootDismissedFlag = false;

  dismissFirstBoot(): void {
    this.firstBootDismissedFlag = true;
    this.notifyIdentity();
  }

  showFirstBootWizard(): boolean {
    return this.needsFirstBoot() && !this.firstBootDismissedFlag;
  }

  /** Local-mode gateways have no caller->human mapping (whoami resolves the
   * literal "operator"). When EXACTLY ONE registered human is on the bus,
   * adopt that identity instead of asking — fixes operator rows rendering as
   * foreign because the wizard name ("Owner") differed from the bus name
   * ("Operator"). Multiple humans -> the wizard still asks. */
  /** The single registered human's name, if exactly one is on the bus —
   * used to PREFILL the wizard name so it matches the bus identity. Does NOT
   * skip the wizard: login (name+password) is required to mint the session
   * cookie that attributed posts + session prompt-inject depend on. */
  suggestedIdentityName(): string | null {
    const humans = this.store
      .getSnapshot()
      .members.filter(
        (member) => member.kind === "human" || member.agent === "human",
      );
    const unique = new Set(humans.map((member) => member.name));
    return unique.size === 1 ? [...unique][0] : null;
  }

  /** First boot LOGS IN (register-or-login): the returned session cookie is
   * the HUMAN Principal — required for attributed thread posts AND session
   * prompt-inject (the AG-UI websocket rejects it without auth). Returns
   * the error message on failure so the wizard can keep the user in place. */
  async completeFirstBoot(
    name: string,
    password: string,
  ): Promise<string | null> {
    try {
      await this.ctx.backend.invoke("login", { name, password });
      await this.ctx.storage.set(IDENTITY_KEY, { name, registered: true });
      this.notifyIdentity();
      // Login rotates the write credentials — status must re-evaluate
      // writeAuthenticated so sign-in affordances retire themselves.
      await this.store.refresh();
      return null;
    } catch (error) {
      this.ctx.fail("nexus.login", error);
      return error instanceof Error ? error.message : String(error);
    }
  }

  // -- conversations ----------------------------------------------------------
  async conversationRows(
    mode: ConversationMode,
    target: string,
    viewAs?: string,
  ): Promise<readonly HistoryRow[]> {
    const me = mode === "dm" && viewAs ? viewAs : this.identityName();
    if (mode === "thread" || mode === "dm") {
      const entries =
        mode === "thread"
          ? await this.store.threadHistory(target, 200)
          : (
              await this.ctx.backend.invoke<{
                entries: HistoryEntry[];
              }>("dm_history", {
                name: target,
                ...(viewAs ? { me: viewAs } : {}),
                limit: 200,
              })
            ).entries;
      const seen = new Set<string>();
      return entries.flatMap((entry) => {
        const key = historyEntryKey(entry);
        if (seen.has(key)) return [];
        seen.add(key);
        return [
          {
            key,
            messageId: entry.messageId ?? null,
            author: entry.from,
            authorKind: this.kindForAgent(entry.from),
            sessionId: this.sessionForAgent(entry.from),
            mine: entry.from === me,
            when: entry.when,
            summary: entry.summary ?? null,
            body: entry.body,
            presence: this.memberForAgent(entry.from)?.presence ?? null,
            currentWork: this.memberForAgent(entry.from)?.currentWork ?? null,
            model: null,
            replies: normalizeReplies(entry),
          },
        ];
      });
    }
    await this.bootstrapSession(target);
    return this.sessionConversationRows(target, me);
  }

  /** Paint the retained per-lane viewport immediately, then reconcile only
   * rows after its settled PACT cursor. A cold/root-replaced lane performs one
   * bounded latest-page read. */
  bootstrapSession(
    target: string,
    runtimeSessionId: string | null = this.sessionForAgent(target),
    verifyRuntime = true,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const exact = normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) {
      return Promise.reject(new Error("session lane authority is incomplete"));
    }
    if (exact && !this.memberForAgent(target, exact)) {
      return this.store.refresh().then(() => {
        if (!this.memberForAgent(target, exact)) {
          throw new Error(
            "session projection no longer matches the exact selected agent and runtime session",
          );
        }
        return this.bootstrapSession(
          target,
          exact.sessionId,
          verifyRuntime,
          exact,
        );
      });
    }
    runtimeSessionId ??= exact?.sessionId ?? null;
    const key = this.sessionLaneKey(target, authority);
    if (runtimeSessionId) {
      this.bindRuntimeSession(target, runtimeSessionId, authority);
    }
    if (verifyRuntime) {
      return this.ctx.backend
        .invoke<unknown>(
          "queue_snapshot",
          this.sessionBackendArgs(target, authority),
        )
        .then(
          (snapshot) => {
            const authoritativeSessionId = queueSnapshotSessionId(snapshot);
            if (authoritativeSessionId) {
              this.bindRuntimeSession(
                target,
                authoritativeSessionId,
                authority,
              );
            }
            const queue = normalizeQueueSnapshot(target, snapshot, false);
            if (queue) this.sessionStream.apply({ ...queue, laneKey: key });
            return this.bootstrapSession(
              target,
              authoritativeSessionId ?? runtimeSessionId,
              false,
              authority,
            );
          },
          () =>
            this.bootstrapSession(target, runtimeSessionId, false, authority),
        );
    }
    const state = this.sessionStream.getSnapshot(key);
    if (state.pactRootId && state.afterCursor) {
      return this.refreshSessionDelta(target, authority);
    }
    return this.hydrateLatestSessionPage(target, false, authority);
  }

  private hydrateLatestSessionPage(
    target: string,
    requirePact = false,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    const generation = this.sessionPactGenerations.get(key) ?? 0;
    const existing = this.sessionBootstraps.get(key);
    if (existing?.generation === generation) return existing.promise;
    const startRevision = this.sessionStream.getSnapshot(key).revision;
    // Start observe first. Posting is never the operation that wakes this lane;
    // live mutations can arrive while the isolated PACT reader hydrates.
    const observe = this.ctx.backend.invoke<{
      events: NexusStreamRow[];
      turnActive?: boolean;
      queue?: unknown;
    }>("observe_tail", this.sessionBackendArgs(target, authority));
    const pact = this.ctx.backend.invoke<NexusTranscriptPageWire>(
      "session_transcript",
      { name: target, direction: "before", limit: 80 },
    );
    const pending = Promise.allSettled([pact, observe])
      .then(([pactResult, observeResult]) => {
        if ((this.sessionPactGenerations.get(key) ?? 0) !== generation) {
          return;
        }
        if (requirePact && pactResult.status === "rejected") {
          throw pactResult.reason;
        }
        if (
          pactResult.status === "rejected" &&
          observeResult.status === "rejected"
        ) {
          throw observeResult.reason ?? pactResult.reason;
        }
        const durableRows =
          pactResult.status === "fulfilled" ? pactResult.value.events : [];
        const tailRows =
          observeResult.status === "fulfilled"
            ? observeResult.value.events
            : [];
        const rows = reconcilePactAndLiveRows(durableRows, tailRows);
        this.sessionStream.seed(
          key,
          rows,
          observeResult.status === "fulfilled"
            ? Boolean(observeResult.value.turnActive)
            : false,
          startRevision,
          pactResult.status === "fulfilled"
            ? transcriptPageMeta(pactResult.value)
            : undefined,
          // A successful latest-page read is the canonical settled viewport.
          // Retain only rows that changed while the read was in flight or are
          // still open; stale WebStream replay rows absent from PACT must not
          // survive an ordinary cold hydrate.
          pactResult.status === "fulfilled",
        );
        if (pactResult.status === "fulfilled") {
          this.blockedSessionBeforeCursors.delete(key);
        }
        const queue = normalizeQueueSnapshot(
          target,
          observeResult.status === "fulfilled"
            ? observeResult.value.queue
            : null,
          observeResult.status === "fulfilled"
            ? Boolean(observeResult.value.turnActive)
            : false,
        );
        if (queue) this.sessionStream.apply({ ...queue, laneKey: key });
      })
      .catch((error) => {
        throw error;
      })
      .finally(() => {
        if (this.sessionBootstraps.get(key)?.promise === pending) {
          this.sessionBootstraps.delete(key);
        }
      });
    this.sessionBootstraps.set(key, { generation, promise: pending });
    return pending;
  }

  refreshSessionDelta(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    const state = this.sessionStream.getSnapshot(key);
    const cursor = state.afterCursor;
    if (!state.pactRootId || !cursor) {
      return this.hydrateLatestSessionPage(target, false, authority);
    }
    const generation = this.sessionPactGenerations.get(key) ?? 0;
    const cursorKey = sessionCursorKey(cursor);
    const existing = this.sessionDeltaLoads.get(key);
    if (existing?.generation === generation && existing.cursor === cursorKey) {
      return existing.promise;
    }
    const pact = this.ctx.backend.invoke<NexusTranscriptPageWire>(
      "session_transcript",
      {
        name: target,
        anchorRowId: cursor.rowId,
        ...(cursor.seq !== null && cursor.seq !== undefined
          ? { anchorSeq: cursor.seq }
          : {}),
        direction: "after",
        limit: 80,
      },
    );
    const observe = this.ctx.backend.invoke<{
      events: NexusStreamRow[];
      turnActive?: boolean;
      queue?: unknown;
    }>("observe_tail", this.sessionBackendArgs(target, authority));
    const pending = Promise.allSettled([pact, observe])
      .then(async ([pactResult, observeResult]) => {
        if ((this.sessionPactGenerations.get(key) ?? 0) !== generation) {
          return;
        }
        if (
          pactResult.status === "rejected" &&
          isMessageStreamAnchorInvalidation(pactResult.reason)
        ) {
          await this.rebaseSessionPactCursors(target, generation, authority);
          return;
        }
        if (
          pactResult.status === "rejected" &&
          observeResult.status === "rejected"
        ) {
          throw observeResult.reason ?? pactResult.reason;
        }
        if (pactResult.status === "rejected") throw pactResult.reason;
        const page = transcriptPageMeta(pactResult.value);
        if (!sessionPageAdvances(cursor, pactResult.value.events ?? [], page)) {
          throw new Error(
            `Nexus PACT after cursor did not advance for ${target}`,
          );
        }
        const applied = this.sessionStream.appendPage(
          key,
          pactResult.value.events ?? [],
          page,
        );
        if (!applied) {
          await this.rebaseSessionPactCursors(target, generation, authority);
          return;
        }
        if (observeResult.status === "fulfilled") {
          this.sessionStream.applyBatch(
            (observeResult.value.events ?? []).map((row) => ({
              session: target,
              laneKey: key,
              op: "upsert" as const,
              row,
              sourceEventId:
                row.streamEventId === null || row.streamEventId === undefined
                  ? undefined
                  : String(row.streamEventId),
              sourceSeq: row.sourceSeq,
            })),
          );
          this.sessionStream.apply({
            session: target,
            laneKey: key,
            op: "turn_active",
            turnActive: Boolean(observeResult.value.turnActive),
          });
          const queue = normalizeQueueSnapshot(
            target,
            observeResult.value.queue,
            Boolean(observeResult.value.turnActive),
          );
          if (queue) this.sessionStream.apply({ ...queue, laneKey: key });
        }
        if (page.hasAfter) {
          await this.refreshSessionDelta(target, authority);
        }
      })
      .finally(() => {
        if (this.sessionDeltaLoads.get(key)?.promise === pending) {
          this.sessionDeltaLoads.delete(key);
        }
      });
    this.sessionDeltaLoads.set(key, {
      generation,
      cursor: cursorKey,
      promise: pending,
    });
    return pending;
  }

  loadEarlierSessionPage(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    const state = this.sessionStream.getSnapshot(key);
    const cursor = state.beforeCursor;
    if (!state.hasBefore || !cursor) {
      return Promise.resolve();
    }
    const generation = this.sessionPactGenerations.get(key) ?? 0;
    const cursorKey = sessionCursorKey(cursor);
    if (this.blockedSessionBeforeCursors.get(key)?.has(cursorKey)) {
      return Promise.resolve();
    }
    const existing = this.sessionPageLoads.get(key);
    if (existing?.generation === generation && existing.cursor === cursorKey) {
      return existing.promise;
    }
    if (state.loadingBefore) return Promise.resolve();
    this.sessionStream.setHistoryLoading(key, true);
    const pending = this.ctx.backend
      .invoke<NexusTranscriptPageWire>("session_transcript", {
        name: target,
        anchorRowId: cursor.rowId,
        ...(cursor.seq !== null && cursor.seq !== undefined
          ? { anchorSeq: cursor.seq }
          : {}),
        direction: "before",
        limit: 80,
      })
      .then(async (page) => {
        if ((this.sessionPactGenerations.get(key) ?? 0) !== generation) {
          this.sessionStream.setHistoryLoading(key, false);
          return;
        }
        const meta = transcriptPageMeta(page);
        if (!sessionPageMovesBefore(cursor, page.events ?? [], meta)) {
          const blocked =
            this.blockedSessionBeforeCursors.get(key) ?? new Set();
          blocked.add(cursorKey);
          this.blockedSessionBeforeCursors.set(key, blocked);
          this.sessionStream.setHistoryLoading(key, false);
          throw new Error(
            `Nexus PACT before cursor did not advance for ${target}`,
          );
        }
        const applied = this.sessionStream.prependPage(
          key,
          page.events ?? [],
          meta,
        );
        if (!applied) {
          await this.rebaseSessionPactCursors(target, generation, authority);
        }
      })
      .catch(async (error) => {
        this.sessionStream.setHistoryLoading(key, false);
        if (
          (this.sessionPactGenerations.get(key) ?? 0) === generation &&
          isMessageStreamAnchorInvalidation(error)
        ) {
          await this.rebaseSessionPactCursors(target, generation, authority);
          return;
        }
        throw error;
      })
      .finally(() => {
        if (this.sessionPageLoads.get(key)?.promise === pending) {
          this.sessionPageLoads.delete(key);
        }
      });
    this.sessionPageLoads.set(key, {
      generation,
      cursor: cursorKey,
      promise: pending,
    });
    return pending;
  }

  /**
   * Rebase a rejected message-stream anchor exactly once. Rows remain mounted
   * while the cursor generation is invalidated; the replacement read is a
   * single bounded latest page and must succeed durably before the caller's
   * surface error can clear.
   */
  private rebaseSessionPactCursors(
    target: string,
    failedGeneration: number,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    const currentGeneration = this.sessionPactGenerations.get(key) ?? 0;
    if (currentGeneration !== failedGeneration) {
      const currentLoad = this.sessionBootstraps.get(key);
      return currentLoad?.generation === currentGeneration
        ? currentLoad.promise
        : Promise.resolve();
    }
    const nextGeneration = failedGeneration + 1;
    this.sessionPactGenerations.set(key, nextGeneration);
    this.sessionPageLoads.delete(key);
    this.sessionDeltaLoads.delete(key);
    this.blockedSessionBeforeCursors.delete(key);
    this.sessionStream.invalidatePactCursors(key);
    return this.hydrateLatestSessionPage(target, true, authority);
  }

  sessionConversationRows(
    target: string,
    me = this.identityName(),
    authority?: NexusSessionLaneAuthority,
  ): readonly HistoryRow[] {
    const key = this.sessionLaneKey(target, authority);
    const events = [...this.sessionStream.getSnapshot(key).rows.values()];
    return events.map((event) => ({
      key: observeEventKey(event),
      messageId: event.messageId ?? event.id ?? null,
      author: event.role === "operator" ? me : target,
      authorKind:
        event.role === "operator" ? "human" : this.kindForAgent(target),
      sessionId: this.sessionForAgent(target, authority),
      mine: event.role === "operator",
      when: event.when,
      summary: null,
      body: event.text,
      presence:
        event.role === "operator"
          ? null
          : (this.memberForAgent(target, authority)?.presence ?? null),
      currentWork:
        event.role === "operator"
          ? null
          : (this.memberForAgent(target, authority)?.currentWork ?? null),
      // Reported state only — no per-conversation model telemetry exists
      // yet, and locally stored picks must never masquerade as it.
      model: null,
      tool: event.tool ?? null,
    }));
  }

  /** Agent mid-turn (RUN_STARTED..RUN_FINISHED) as of the last session
   * live stream — drives the composer's Queue/Steer fork. */
  turnActive(target: string, authority?: NexusSessionLaneAuthority): boolean {
    return this.sessionStream.getSnapshot(
      this.sessionLaneKey(target, authority),
    ).turnActive;
  }

  queueProjection(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): {
    messages: PendingMessage[];
    redirectMode: NexusRedirectMode;
    revision: number;
    sequence: number;
  } {
    const state = this.sessionStream.getSnapshot(
      this.sessionLaneKey(target, authority),
    );
    const commands = state.queueCommands ?? new Map();
    return {
      messages: [...commands.values()]
        .filter(
          (command) =>
            command.state !== "completed" && command.state !== "cancelled",
        )
        .map((command) => ({
          id: command.commandId,
          commandId: command.commandId,
          ...(command.clientMessageId
            ? { clientMessageId: command.clientMessageId }
            : {}),
          ...(command.sessionId ? { sessionId: command.sessionId } : {}),
          content: command.text,
          timestamp: command.createdAt,
          state: command.state,
          ...(command.mode === "queue" || command.mode === "redirect"
            ? { mode: command.mode }
            : {}),
          ...(command.revision !== undefined
            ? { revision: command.revision }
            : {}),
          ...(command.sequence !== undefined
            ? { sequence: command.sequence }
            : {}),
          ...(command.error ? { error: command.error } : {}),
        })),
      redirectMode: state.redirectMode ?? "none",
      revision: state.queueRevision ?? 0,
      sequence: state.queueSequence ?? 0,
    };
  }

  markQueueSaving(
    target: string,
    text: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const sessionId = this.sessionForAgent(target, authority);
    this.sessionStream.apply({
      session: target,
      laneKey: this.sessionLaneKey(target, authority),
      runtimeSessionId: sessionId,
      op: "queue_transition",
      command: {
        commandId: clientMessageId,
        clientMessageId,
        sessionId,
        text,
        state: "saving",
        createdAt: Date.now(),
      },
    });
  }

  markQueueFailed(
    target: string,
    text: string,
    clientMessageId: string,
    error: unknown,
    authority?: NexusSessionLaneAuthority,
  ): void {
    const sessionId = this.sessionForAgent(target, authority);
    this.sessionStream.apply({
      session: target,
      laneKey: this.sessionLaneKey(target, authority),
      runtimeSessionId: sessionId,
      op: "queue_transition",
      command: {
        commandId: clientMessageId,
        clientMessageId,
        sessionId,
        text,
        state: "failed",
        createdAt: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  async mutateQueue(
    target: string,
    action: "cancel" | "edit" | "reorder" | "redirect_now",
    options: {
      commandId?: string;
      text?: string;
      commandIds?: string[];
      expectedRevision?: number;
      expectedRevisions?: { commandId: string; revision: number }[];
    },
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    type MutationReceipt = {
      commandId?: string | null;
      sessionId?: string | null;
      state: NexusQueueState;
      steerCapability: NexusRedirectMode;
      revision?: number | null;
      seq: number;
    };
    const invokeMutation = (
      mutationOptions: typeof options,
    ): Promise<MutationReceipt> =>
      this.ctx.backend.invoke<MutationReceipt>("queue_mutate", {
        ...this.sessionBackendArgs(target, authority),
        action,
        ...mutationOptions,
        clientMutationId: makeClientCommandId(target),
      });
    let receipt: MutationReceipt | null = null;
    let mutationOptions = options;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        receipt = await invokeMutation(mutationOptions);
        break;
      } catch (error) {
        if (!isSettledQueueMutationConflict(error)) throw error;
        await this.refreshQueueProjection(target, authority);
        const current = options.commandId
          ? this.sessionStream
              .getSnapshot(key)
              .queueCommands.get(options.commandId)
          : null;
        // A stale Cancel is already satisfied when daemon truth no longer has
        // a pending command. Reconcile silently instead of stacking toasts.
        if (action === "cancel" && (!current || current.state !== "queued")) {
          return;
        }
        if (
          action === "cancel" &&
          attempt === 0 &&
          current?.revision !== undefined &&
          current.revision !== mutationOptions.expectedRevision
        ) {
          mutationOptions = {
            ...mutationOptions,
            expectedRevision: current.revision,
          };
          continue;
        }
        throw error;
      }
    }
    if (!receipt) return;
    const commandId = receipt.commandId ?? options.commandId;
    const current = commandId
      ? this.sessionStream.getSnapshot(key).queueCommands.get(commandId)
      : null;
    if (current && commandId) {
      this.sessionStream.apply({
        session: target,
        laneKey: key,
        runtimeSessionId:
          receipt.sessionId ?? this.sessionForAgent(target, authority),
        op: "queue_transition",
        command: {
          ...current,
          commandId,
          state: receipt.state,
          ...(action === "edit" && options.text ? { text: options.text } : {}),
          ...(action === "redirect_now" ? { mode: "redirect" } : {}),
          ...(receipt.revision !== null && receipt.revision !== undefined
            ? { revision: receipt.revision }
            : {}),
          sequence: receipt.seq,
        },
        queueRevision: receipt.seq,
        queueSequence: receipt.seq,
        redirectMode: receipt.steerCapability,
      });
    }
  }

  async refreshQueueProjection(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    const key = this.sessionLaneKey(target, authority);
    const snapshot = await this.ctx.backend.invoke<unknown>(
      "queue_snapshot",
      this.sessionBackendArgs(target, authority),
    );
    const runtimeSessionId = queueSnapshotSessionId(snapshot);
    if (runtimeSessionId) {
      const changed = this.bindRuntimeSession(
        target,
        runtimeSessionId,
        authority,
      );
      if (changed) {
        void this.bootstrapSession(
          target,
          runtimeSessionId,
          false,
          authority,
        ).catch((error) =>
          this.ctx.fail(`nexus.observe_tail(${target})`, error),
        );
      }
    }
    const mutation = normalizeQueueSnapshot(target, snapshot, false);
    if (mutation) this.sessionStream.apply({ ...mutation, laneKey: key });
  }

  dismissQueueMessage(
    target: string,
    commandId: string,
    authority?: NexusSessionLaneAuthority,
  ): void {
    this.sessionStream.dismissQueueCommand(
      this.sessionLaneKey(target, authority),
      commandId,
    );
  }

  /** Immediate redirect through the daemon-advertised adapter. */
  async steerSession(
    target: string,
    text: string,
    clientMessageId = this.createSessionMessageId(target),
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    try {
      await this.ctx.backend.invoke("steer", {
        ...this.sessionBackendArgs(target, authority),
        message: text,
        clientMessageId,
      });
    } catch (error) {
      if (!isActiveTurnRequiredError(error)) throw error;

      // The daemon's typed rejection is newer authority than the pushed turn
      // bit that selected steer. Clear that stale bit before hydrating the
      // queue so normalizeQueueSnapshot does not preserve a ghost busy lane.
      // C26 I14 deliberately keeps the draft and does NOT convert this failed
      // steer into a prompt behind the user's back.
      this.sessionStream.apply({
        session: target,
        laneKey: this.sessionLaneKey(target, authority),
        runtimeSessionId: this.sessionForAgent(target, authority),
        op: "turn_active",
        turnActive: false,
      });
      try {
        await this.refreshQueueProjection(target, authority);
      } catch (refreshError) {
        this.ctx.fail(`nexus.queue_snapshot(${target})`, refreshError);
      }
      throw error;
    }
  }

  /** Stop the active turn without replacement input (the visible session
   * Stop). The backend returns only after the interrupt.ack AND the
   * completed caller-bound command.receipt both arrive. */
  async interruptSession(
    target: string,
    clientMessageId = this.createSessionMessageId(target),
    authority?: NexusSessionLaneAuthority,
  ): Promise<void> {
    await this.ctx.backend.invoke("interrupt", {
      ...this.sessionBackendArgs(target, authority),
      clientMessageId,
    });
  }

  /** Open a conversation as a SIDE CHAT in the right rail (Owner's "side
   * chat" — inspect a thread/lane without leaving the current view). The
   * nexus-side-chat surface is slot:right, so the kernel places it in the
   * right region. */
  openSideChat(
    mode: ConversationMode,
    target: string | undefined,
    me?: string,
    view?: "brief",
    options: OpenSideChatOptions = {},
  ): void {
    if (!target) return;
    const params = {
      mode,
      target,
      ...(me ? { me } : {}),
      ...(view ? { view } : {}),
    };
    const chatBinding: ChatPaneBinding = {
      resolverId: "lens.nexus.conversation",
      target: {
        mode,
        target,
        ...(me ? { me } : {}),
      },
      bindingRef: {
        subject: {
          kind: nexusBindingKind(mode),
          id: target,
          label: nexusBindingLabel(mode, target),
        },
        title: conversationTitle(mode, target),
      },
      metadata: {
        mode,
        ...(me ? { me } : {}),
        source: "nexus",
      },
    };
    this.ctx.nav.openSurface("nexus-side-chat", params, {
      title: conversationTitle(mode, target),
      chatBinding,
      ...(options.placement ? { placement: options.placement } : {}),
    });
  }

  /** Open an agent SESSION: the transcript in the main lane AND the brief
   * in the right rail (the i chip). Clicking an agent must never hide the
   * messages/history — the brief rides alongside, not instead. */
  openAgentSession(
    target: string | undefined,
    authority?: NexusSessionLaneAuthority,
  ): void {
    if (!target) return;
    this.openConversation("session", target, authority);
    this.openAgentBrief(target);
  }

  /** Open an agent's SESSION BRIEF in the right rail. The brief surface has
   * presentation:"inspector" — the header strip shows it under the ⓘ chip
   * (highlighted while active), never as a named tab. Named side-chat tabs
   * are for DMs (Owner 2026-07-05). */
  openAgentBrief(target: string | undefined): void {
    if (!target) return;
    this.ctx.nav.openSurface(
      "nexus-agent-brief",
      { target },
      { title: target },
    );
    // Retarget an already-open brief (kernel dedupes by surface identity).
    window.dispatchEvent(
      new CustomEvent("lens:nexus-agent-brief-params", { detail: { target } }),
    );
  }

  /** Open a THREAD's brief in the right rail — the ⓘ gesture for thread
   * lanes. Same inspector pattern as the agent brief: one shared kernel
   * renderer, thread-lane contract. */
  openThreadBrief(target: string | undefined): void {
    if (!target) return;
    this.ctx.nav.openSurface(
      "nexus-thread-brief",
      { target },
      { title: `#${target}` },
    );
    window.dispatchEvent(
      new CustomEvent("lens:nexus-thread-brief-params", { detail: { target } }),
    );
  }

  /** Sync cache lookup for a bus message; a miss kicks off the async fetch
   * so the conversation's 2s live-follow tick picks it up next rebuild. */
  resolvedMessage(id: string): NexusResolvedMessage | null {
    const hit = this.messageCache.get(id);
    if (hit) return hit;
    if (!this.messageInFlight.has(id) && !this.messageFailed.has(id)) {
      this.messageInFlight.add(id);
      void this.ctx.backend
        .invoke<NexusResolvedMessage>("read_message", { id })
        .then((message) => {
          if (message) this.messageCache.set(id, message);
        })
        .catch(() => {
          // Routine, not an error: ids outside the operator's read scope
          // won't resolve — the chip keeps its raw payload. Remember the
          // failure so the 2s live-follow tick doesn't retry forever.
          this.messageFailed.add(id);
        })
        .finally(() => this.messageInFlight.delete(id));
    }
    return null;
  }

  /** Create a channel then refresh + open it. */
  async createThread(name: string, members: string[] = []): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    try {
      await this.ctx.backend.invoke("create_thread", {
        name: clean,
        ...(members.length ? { members } : {}),
      });
      await this.store.refresh();
      this.openConversation("thread", clean);
    } catch (error) {
      this.ctx.fail("nexus.create_thread", error);
    }
  }

  async renameThread(name: string, nextName: string): Promise<string | null> {
    const oldName = name.trim().replace(/^#+\s*/, "");
    const clean = nextName.trim().replace(/^#+\s*/, "");
    if (!oldName || !clean) return null;
    if (oldName === clean) return clean;
    try {
      await this.ctx.backend.invoke("rename_thread", {
        name: oldName,
        newName: clean,
      });
      await this.store.refresh();
      this.openConversation("thread", clean);
      return clean;
    } catch (error) {
      this.ctx.fail(`nexus.rename_thread(${oldName})`, error);
      throw error;
    }
  }

  /** Rename a Nexus identity through the daemon's admin command spine.
   * ``source`` is immutable identity, never the mutable roster label. */
  async renameAgent(
    source: string,
    currentName: string,
    nextName: string,
  ): Promise<string | null> {
    const stableSource = source.trim();
    const previous = currentName.trim();
    const clean = nextName.trim();
    if (!stableSource || !previous || !clean) return null;
    if (previous === clean) return clean;
    try {
      const result = await this.ctx.backend.invoke<{
        name: string;
        agentId?: string;
        sessionId?: string;
      }>("rename_agent", { source: stableSource, newName: clean });
      await this.store.refresh();
      if (this.lane?.mode === "session" && this.lane.target === previous) {
        const authority = normalizeSessionLaneAuthority({
          agentId: result.agentId ?? this.lane.agentId ?? stableSource,
          sessionId: result.sessionId ?? this.lane.sessionId ?? "",
        });
        this.openAgentSession(result.name, authority ?? undefined);
      }
      return result.name;
    } catch (error) {
      this.ctx.fail(`nexus.rename_agent(${stableSource})`, error);
      throw error;
    }
  }

  /** Stop the live process while preserving the daemon-owned identity. */
  async killAgent(source: string): Promise<void> {
    const stableSource = source.trim();
    if (!stableSource) return;
    try {
      await this.ctx.backend.invoke("kill_agent", { name: stableSource });
      await this.refreshAgentUntil(
        stableSource,
        (member) => member == null || !isLivePresence(member.presence),
      );
    } catch (error) {
      this.ctx.fail(`nexus.kill_agent(${stableSource})`, error);
      throw error;
    }
  }

  /** Delete the daemon-owned identity; durable PACT history is not touched. */
  async deleteAgent(source: string, currentName: string): Promise<void> {
    const stableSource = source.trim();
    const name = currentName.trim();
    if (!stableSource || !name) return;
    try {
      await this.ctx.backend.invoke("delete_agent", { name: stableSource });
      try {
        await this.ctx.backend.invoke("observe_stop", { name });
      } catch (error) {
        this.ctx.fail(`nexus.observe_stop(${name})`, error);
      }
      this.pendingSessionMutations = this.pendingSessionMutations.filter(
        (mutation) => mutation.session !== name,
      );
      this.sessionBootstraps.delete(name);
      this.sessionPactGenerations.delete(name);
      this.sessionPageLoads.delete(name);
      this.sessionDeltaLoads.delete(name);
      this.blockedSessionBeforeCursors.delete(name);
      this.sessionStream.discard(name);
      this.discardSessionModelBinding(name, null);
      await this.refreshAgentUntil(stableSource, (member) => member == null);
      if (this.lane?.mode === "session" && this.lane.target === name) {
        this.lane = null;
        for (const listener of this.laneListeners) listener();
        this.ctx.nav.openSurface("nexus", {}, { title: "Nexus" });
      }
    } catch (error) {
      this.ctx.fail(`nexus.delete_agent(${stableSource})`, error);
      throw error;
    }
  }

  private async refreshAgentUntil(
    source: string,
    settled: (member: NexusMember | null) => boolean,
  ): Promise<void> {
    for (let attempt = 0; attempt < LIFECYCLE_REFRESH_ATTEMPTS; attempt += 1) {
      await this.store.refresh();
      const member =
        this.store
          .getSnapshot()
          .members.find(
            (candidate) =>
              candidate.agentId === source ||
              (candidate.agentId == null && candidate.name === source),
          ) ?? null;
      if (settled(member)) return;
      if (attempt < LIFECYCLE_REFRESH_ATTEMPTS - 1) {
        await new Promise((resolve) =>
          globalThis.setTimeout(resolve, LIFECYCLE_REFRESH_DELAY_MS),
        );
      }
    }
  }

  async deleteThread(name: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    try {
      await this.ctx.backend.invoke("delete_thread", { name: clean });
      await this.store.refresh();
      if (this.lane?.mode === "thread" && this.lane.target === clean) {
        this.lane = null;
        for (const listener of this.laneListeners) listener();
        this.ctx.nav.openSurface("nexus", {}, { title: "Nexus" });
      }
    } catch (error) {
      this.ctx.fail(`nexus.delete_thread(${clean})`, error);
      throw error;
    }
  }

  async addThreadMember(name: string, member: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    const cleanMember = member.trim();
    if (!clean || !cleanMember) return;
    const thread = this.store
      .getSnapshot()
      .threads.find((candidate) => candidate.name === clean);
    if (thread?.members.includes(cleanMember)) return;
    try {
      await this.ctx.backend.invoke("add_thread_member", {
        name: clean,
        member: cleanMember,
      });
      await this.store.refresh();
    } catch (error) {
      this.ctx.fail(`nexus.add_thread_member(${clean})`, error);
      throw error;
    }
  }

  async removeThreadMember(name: string, member: string): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    const cleanMember = member.trim();
    if (!clean || !cleanMember) return;
    const thread = this.store
      .getSnapshot()
      .threads.find((candidate) => candidate.name === clean);
    if (!thread?.members.includes(cleanMember)) return;
    try {
      await this.ctx.backend.invoke("remove_thread_member", {
        name: clean,
        member: cleanMember,
      });
      await this.store.refresh();
    } catch (error) {
      this.ctx.fail(`nexus.remove_thread_member(${clean})`, error);
      throw error;
    }
  }

  async threadDescription(name: string): Promise<string> {
    try {
      const result = await this.ctx.backend.invoke<{
        metadata?: { description?: unknown };
      }>("thread_metadata", { name });
      const description = result.metadata?.description;
      return typeof description === "string" ? description : "";
    } catch (error) {
      this.ctx.fail(`nexus.thread_metadata(${name})`, error);
      return "";
    }
  }

  async setThreadDescription(name: string, description: string): Promise<void> {
    try {
      await this.ctx.backend.invoke("set_thread_description", {
        name,
        description,
      });
    } catch (error) {
      this.ctx.fail(`nexus.set_thread_description(${name})`, error);
      throw error;
    }
  }

  // Discovered command catalogs per session target; null = the gateway
  // answered nothing (predates the command surface) — stay passthrough.
  private commandCatalogs = new Map<string, NexusCommandCatalog | null>();
  private commandCatalogFetches = new Set<string>();

  /** Fire-and-forget discovery (spec §13.6): routing always uses whatever is
   * loaded RIGHT NOW; a fetch never blocks or queues composer text. */
  ensureCommandCatalog(target: string): void {
    if (this.commandCatalogs.has(target)) return;
    if (this.commandCatalogFetches.has(target)) return;
    this.commandCatalogFetches.add(target);
    void this.ctx.backend
      .invoke<NexusCommandCatalog>("commands", this.sessionBackendArgs(target))
      .then((catalog) => {
        this.commandCatalogs.set(target, catalog);
      })
      .catch(() => {
        this.commandCatalogs.set(target, null);
      })
      .finally(() => {
        this.commandCatalogFetches.delete(target);
      });
  }

  commandCatalogFor(target: string): NexusCommandCatalog | null {
    return this.commandCatalogs.get(target) ?? null;
  }

  sessionModelSnapshot(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): SessionModelSnapshot {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.getSnapshot(binding)
      : EMPTY_SESSION_MODEL_SNAPSHOT;
  }

  async refreshSessionModelCatalog(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): Promise<SessionModelSnapshot> {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    if (!binding) {
      throw new Error(
        "session model catalog requires a connected gateway, stable agent id, and runtime session id",
      );
    }
    const requestGeneration = this.beginSessionModelCatalogRequest(binding);
    let catalog: unknown;
    try {
      catalog = await this.ctx.backend.invoke(
        "models",
        this.sessionBackendArgs(target, authority),
      );
    } catch (error) {
      if (
        this.isCurrentSessionModelCatalogRequest(
          target,
          binding,
          requestGeneration,
          authority,
        )
      ) {
        this.sessionModels.replaceCatalog(binding, null);
      }
      throw error;
    }
    if (
      !this.isCurrentSessionModelCatalogRequest(
        target,
        binding,
        requestGeneration,
        authority,
      )
    ) {
      const current = this.reconcileSessionModelBinding(
        target,
        undefined,
        authority,
      );
      return current
        ? this.sessionModels.getSnapshot(current)
        : EMPTY_SESSION_MODEL_SNAPSHOT;
    }
    this.sessionModels.replaceCatalog(binding, catalog);
    return this.sessionModels.getSnapshot(binding);
  }

  setDesiredSessionModel(
    target: string,
    selection: DesiredSessionModelSelection | null,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding ? this.sessionModels.setDesired(binding, selection) : false;
  }

  freezeSessionModelPrompt(
    target: string,
    input: Readonly<{ clientMessageId: string; text: string }>,
    authority?: NexusSessionLaneAuthority,
  ): FrozenSessionModelPrompt | null {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding ? this.sessionModels.freezePrompt(binding, input) : null;
  }

  freezeSessionModelRetry(
    target: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): FrozenSessionModelPrompt | null {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.freezeRetry(binding, clientMessageId)
      : null;
  }

  rollbackSessionModelRetry(
    target: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.rollbackRetry(binding, clientMessageId)
      : false;
  }

  markSessionModelRetryQueued(
    target: string,
    clientMessageId: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const binding = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return binding
      ? this.sessionModels.markRetryQueued(binding, clientMessageId)
      : false;
  }

  async send(
    mode: ConversationMode,
    target: string,
    body: string,
    options: {
      clientMessageId?: string;
      modelPrompt?: FrozenSessionModelPrompt;
      sessionAuthority?: NexusSessionLaneAuthority;
    } = {},
  ): Promise<void> {
    if (mode === "thread") {
      await this.ctx.backend.invoke("post", { thread: target, message: body });
    } else if (mode === "dm") {
      await this.ctx.backend.invoke("dm", { name: target, message: body });
    } else {
      if (
        options.sessionAuthority !== undefined &&
        !this.memberForAgent(target, options.sessionAuthority)
      ) {
        throw new Error(
          "session prompt no longer matches the exact selected agent and runtime session",
        );
      }
      this.ensureCommandCatalog(target);
      const routed = routeComposerText(this.commandCatalogs.get(target), body);
      if (routed.kind === "command") {
        if (options.modelPrompt) {
          throw new Error(
            "configured model selection cannot be applied to a harness command",
          );
        }
        await this.ctx.backend.invoke("command", {
          name: target,
          command: routed.name,
          ...(Object.keys(routed.args).length > 0 ? { args: routed.args } : {}),
          clientCommandId: makeClientCommandId(target),
        });
        return;
      }
      const clientMessageId =
        options.clientMessageId ?? this.createSessionMessageId(target);
      const modelPrompt = options.modelPrompt;
      const modelBinding = modelPrompt
        ? this.reconcileSessionModelBinding(
            target,
            undefined,
            options.sessionAuthority,
          )
        : null;
      const catalog = modelBinding
        ? this.sessionModels.getSnapshot(modelBinding).catalog
        : null;
      if (
        modelPrompt &&
        (!modelBinding ||
          options.clientMessageId !== modelPrompt.clientMessageId ||
          clientMessageId !== modelPrompt.clientMessageId ||
          body !== modelPrompt.text ||
          modelPrompt.selection.expectedSessionId !== modelBinding.sessionId ||
          !catalog ||
          modelPrompt.selection.catalogRevision !== catalog.catalogRevision ||
          modelPrompt.selection.expectedRuntimeId !== catalog.runtimeId ||
          modelPrompt.selection.expectedAdapterGeneration !==
            catalog.adapterGeneration ||
          !this.sessionModels.isFrozenPromptPending(modelBinding, modelPrompt))
      ) {
        if (modelBinding) {
          this.sessionModels.cancelFrozenPrompt(modelBinding, modelPrompt);
        }
        throw new Error(
          "configured prompt no longer matches the exact bound session catalog",
        );
      }
      let receipt: NexusQueueReceipt;
      try {
        receipt = await this.ctx.backend.invoke<NexusQueueReceipt>("prompt", {
          ...this.sessionBackendArgs(target, options.sessionAuthority),
          message: body,
          clientMessageId,
          ...(modelPrompt ? { modelSelection: modelPrompt.selection } : {}),
        });
      } catch (error) {
        if (modelPrompt && modelBinding) {
          this.sessionModels.cancelFrozenPrompt(modelBinding, modelPrompt);
        }
        throw error;
      }
      if (
        modelPrompt &&
        (!isQueueReceipt(receipt) ||
          receipt.clientMessageId !== clientMessageId ||
          receipt.sessionId !== modelBinding?.sessionId)
      ) {
        if (modelBinding) {
          this.sessionModels.cancelFrozenPrompt(modelBinding, modelPrompt);
        }
        throw new Error(
          "configured prompt was not durably accepted by the target queue",
        );
      }
      if (isQueueReceipt(receipt)) {
        const key = this.sessionLaneKey(target, options.sessionAuthority);
        const current = this.sessionStream
          .getSnapshot(key)
          .queueCommands.get(clientMessageId);
        this.sessionStream.apply({
          session: target,
          laneKey: key,
          runtimeSessionId:
            receipt.sessionId ??
            this.sessionForAgent(target, options.sessionAuthority),
          op: "queue_transition",
          command: {
            commandId: receipt.commandId,
            clientMessageId: receipt.clientMessageId ?? clientMessageId,
            sessionId:
              receipt.sessionId ??
              this.sessionForAgent(target, options.sessionAuthority),
            text: body,
            state: receipt.state,
            createdAt: current?.createdAt ?? Date.now(),
            revision: receipt.revision,
            sequence: receipt.seq,
          },
          queueRevision: receipt.revision,
          queueSequence: receipt.seq,
        });
      }
    }
  }

  /** Allocate the identity shared by the optimistic row, gateway input
   * envelope, and canonical WebStream user echo. */
  createSessionMessageId(target: string): string {
    return makeClientMessageId(target);
  }

  sessionTextUsesPrompt(target: string, body: string): boolean {
    return (
      routeComposerText(this.commandCatalogs.get(target), body).kind !==
      "command"
    );
  }

  // -- lookups -------------------------------------------------------------------
  memberForAgent(
    name: string,
    authority?: NexusSessionLaneAuthority,
  ): NexusMember | null {
    const members = this.store.getSnapshot().members;
    if (authority !== undefined) {
      const exact = normalizeSessionLaneAuthority(authority);
      if (!exact) return null;
      const matches = members.filter(
        (member) =>
          member.agentId === exact.agentId &&
          member.sessionId === exact.sessionId,
      );
      return matches.length === 1 ? matches[0] : null;
    }
    const matches = members.filter((member) => member.name === name);
    return matches.length === 1 ? matches[0] : null;
  }

  sessionForAgent(
    name: string,
    authority?: NexusSessionLaneAuthority,
  ): string | null {
    return this.memberForAgent(name, authority)?.sessionId ?? null;
  }

  private sessionBackendArgs(
    target: string,
    authority?: NexusSessionLaneAuthority,
  ): {
    name: string;
    agentId?: string;
    sessionId?: string;
  } {
    const member = this.memberForAgent(target, authority);
    const sessionId = authority
      ? member?.sessionId
      : (this.sessionBindings.get(target) ?? member?.sessionId ?? null);
    return {
      name: target,
      ...(member?.agentId ? { agentId: member.agentId } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  private bindRuntimeSession(
    target: string,
    runtimeSessionId: string,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const exact = normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) {
      throw new Error("session lane authority is incomplete");
    }
    if (exact) {
      if (
        runtimeSessionId !== exact.sessionId ||
        !this.memberForAgent(target, exact)
      ) {
        throw new Error(
          "session projection no longer matches the exact selected agent and runtime session",
        );
      }
      const key = this.sessionLaneKey(target, exact);
      const current = this.sessionStream.getSnapshot(key);
      this.reconcileSessionModelBinding(target, runtimeSessionId, exact);
      if (current.runtimeSessionId === runtimeSessionId) return false;
      this.sessionPactGenerations.set(
        key,
        (this.sessionPactGenerations.get(key) ?? 0) + 1,
      );
      this.sessionBootstraps.delete(key);
      this.sessionPageLoads.delete(key);
      this.sessionDeltaLoads.delete(key);
      this.blockedSessionBeforeCursors.delete(key);
      this.sessionStream.bindRuntimeSession(key, runtimeSessionId);
      return true;
    }
    const previous = this.sessionBindings.get(target);
    if (previous === runtimeSessionId) {
      this.reconcileSessionModelBinding(target, runtimeSessionId);
      return false;
    }
    if (previous) {
      this.discardSessionModelBinding(target, previous);
    }
    this.sessionBindings.set(target, runtimeSessionId);
    this.reconcileSessionModelBinding(target, runtimeSessionId);
    this.sessionPactGenerations.set(
      target,
      (this.sessionPactGenerations.get(target) ?? 0) + 1,
    );
    this.sessionBootstraps.delete(target);
    this.sessionPageLoads.delete(target);
    this.sessionDeltaLoads.delete(target);
    this.blockedSessionBeforeCursors.delete(target);
    this.sessionStream.bindRuntimeSession(target, runtimeSessionId);
    return true;
  }

  private reconcileSessionModelBinding(
    target: string,
    runtimeSessionId?: string | null,
    authority?: NexusSessionLaneAuthority,
  ): SessionModelBinding | null {
    const snapshot = this.store.getSnapshot();
    const gateway = snapshot.status?.gatewayUrl?.trim() ?? "";
    const connected = snapshot.status?.connected === true;
    const exact =
      authority === undefined ? null : normalizeSessionLaneAuthority(authority);
    if (authority !== undefined && !exact) return null;
    const member = exact
      ? this.memberForAgent(target, exact)
      : runtimeSessionId
        ? uniqueMember(
            snapshot.members.filter(
              (candidate) =>
                candidate.name === target &&
                candidate.sessionId === runtimeSessionId,
            ),
          )
        : this.memberForAgent(target);
    const agentId = member?.agentId?.trim() ?? "";
    const sessionId = (
      exact?.sessionId ??
      runtimeSessionId ??
      (authority === undefined ? this.sessionBindings.get(target) : null) ??
      member?.sessionId ??
      ""
    ).trim();
    const next =
      connected && gateway && agentId && sessionId
        ? { gateway, agentId, sessionId }
        : null;
    if (!next) return null;
    const key = sessionModelBindingKey(next);
    const current = this.sessionModelBindings.get(key);
    if (current) return current;
    this.sessionModelBindings.set(key, next);
    this.sessionModels.replaceBinding(null, next);
    return next;
  }

  private pruneSessionModelBindings(): void {
    const snapshot = this.store.getSnapshot();
    const gateway = snapshot.status?.gatewayUrl?.trim() ?? "";
    const connected = snapshot.status?.connected === true;
    for (const [key, binding] of this.sessionModelBindings) {
      const stillExact =
        connected &&
        binding.gateway === gateway &&
        snapshot.members.some(
          (member) =>
            member.agentId === binding.agentId &&
            member.sessionId === binding.sessionId,
        );
      if (stillExact) continue;
      this.sessionModelBindings.delete(key);
      this.sessionModelCatalogRequests.delete(sessionModelBindingKey(binding));
      this.sessionModels.discard(binding);
    }
  }

  private isCurrentSessionModelCatalogRequest(
    target: string,
    binding: SessionModelBinding,
    requestGeneration: number,
    authority?: NexusSessionLaneAuthority,
  ): boolean {
    const current = this.reconcileSessionModelBinding(
      target,
      undefined,
      authority,
    );
    return (
      this.sessionModelCatalogRequests.get(sessionModelBindingKey(binding)) ===
        requestGeneration &&
      current?.gateway === binding.gateway &&
      current.agentId === binding.agentId &&
      current.sessionId === binding.sessionId
    );
  }

  private acceptSessionModelReceipt(
    receipt: NexusTerminalCommandReceipt &
      Readonly<{ session: string; laneKey?: string }>,
  ): void {
    const gateway = this.store.getSnapshot().status?.gatewayUrl?.trim() ?? "";
    if (receipt.laneKey) {
      const binding = this.sessionModelBindings.get(receipt.laneKey);
      if (
        !binding ||
        binding.gateway !== gateway ||
        binding.sessionId !== receipt.sessionId
      ) {
        return;
      }
      this.sessionModels.acceptReceipt(binding, receipt);
      return;
    }
    const matches = [...this.sessionModelBindings.values()].filter(
      (binding) =>
        binding.gateway === gateway && binding.sessionId === receipt.sessionId,
    );
    if (matches.length !== 1) return;
    this.sessionModels.acceptReceipt(matches[0], receipt);
  }

  private discardSessionModelBinding(
    target: string,
    sessionId: string | null,
    authority?: NexusSessionLaneAuthority,
    gateway?: string,
  ): void {
    const exact = normalizeSessionLaneAuthority(authority);
    const exactGateway = gateway?.trim() || null;
    const matches = exact
      ? [...this.sessionModelBindings.values()].filter(
          (binding) =>
            binding.agentId === exact.agentId &&
            binding.sessionId === exact.sessionId &&
            (!exactGateway || binding.gateway === exactGateway),
        )
      : sessionId
        ? [...this.sessionModelBindings.values()].filter(
            (binding) => binding.sessionId === sessionId,
          )
        : (() => {
            const member = this.memberForAgent(target);
            if (!member?.agentId) return [];
            return [...this.sessionModelBindings.values()].filter(
              (binding) =>
                binding.agentId === member.agentId &&
                binding.sessionId === member.sessionId,
            );
          })();
    if (matches.length !== 1) return;
    this.removeSessionModelBindingReference(matches[0]);
  }

  private beginSessionModelCatalogRequest(
    binding: SessionModelBinding,
  ): number {
    const key = sessionModelBindingKey(binding);
    const generation = ++this.sessionModelCatalogRequestCounter;
    this.sessionModelCatalogRequests.delete(key);
    this.sessionModelCatalogRequests.set(key, generation);
    while (this.sessionModelCatalogRequests.size > 128) {
      const oldest = this.sessionModelCatalogRequests.keys().next().value;
      if (typeof oldest !== "string") break;
      this.sessionModelCatalogRequests.delete(oldest);
    }
    return generation;
  }

  private removeSessionModelBindingReference(
    binding: SessionModelBinding,
  ): void {
    this.sessionModelBindings.delete(sessionModelBindingKey(binding));
    this.sessionModelCatalogRequests.delete(sessionModelBindingKey(binding));
    this.sessionModels.discard(binding);
  }

  kindForAgent(name: string): string {
    const member = this.memberForAgent(name);
    if (!member) return "other";
    // Live member rows carry kind ("human"/"agent") separate from the
    // harness field — humans are humans regardless of transport.
    if (member.kind === "human") return "human";
    return member.agent ?? "other";
  }

  projectForAgent(name: string): string | null {
    return this.memberForAgent(name)?.project ?? null;
  }
}

export function conversationTitle(
  mode: ConversationMode,
  target: string,
): string {
  if (mode === "thread") return `# ${target}`;
  if (mode === "dm") return `\u2709 ${target}`;
  return target;
}

function nexusBindingKind(mode: ConversationMode): string {
  if (mode === "thread") return "lens.plugins.nexus.thread";
  if (mode === "dm") return "lens.plugins.nexus.dm";
  return "lens.plugins.nexus.agent";
}

function sessionModelBindingKey(binding: SessionModelBinding): string {
  return JSON.stringify([binding.gateway, binding.agentId, binding.sessionId]);
}

function normalizeSessionLaneAuthority(
  value: NexusSessionLaneAuthority | undefined,
): NexusSessionLaneAuthority | null {
  const agentId = value?.agentId?.trim() ?? "";
  const sessionId = value?.sessionId?.trim() ?? "";
  return agentId && sessionId ? { agentId, sessionId } : null;
}

function sameActiveLane(
  current: NexusActiveLane | null,
  mode: ConversationMode,
  target: string,
  authority: NexusSessionLaneAuthority | null,
): boolean {
  return (
    current?.mode === mode &&
    current.target === target &&
    (current.agentId ?? null) === (authority?.agentId ?? null) &&
    (current.sessionId ?? null) === (authority?.sessionId ?? null)
  );
}

function uniqueMember(members: readonly NexusMember[]): NexusMember | null {
  return members.length === 1 ? members[0] : null;
}

function nexusBindingLabel(mode: ConversationMode, target: string): string {
  if (mode === "thread") return `#${target}`;
  if (mode === "dm") return `@${target}`;
  return target;
}

type HistoryEntry = {
  messageId?: string | null;
  from: string;
  when: number;
  summary?: string | null;
  body: string;
  replies?: unknown;
  replyCount?: unknown;
  reply_count?: unknown;
  replyAuthors?: unknown;
  reply_authors?: unknown;
  repliers?: unknown;
  lastReplyAt?: unknown;
  last_reply_at?: unknown;
  lastAt?: unknown;
};

function historyEntryKey(entry: HistoryEntry): string {
  if (entry.messageId) return `message:${entry.messageId}`;
  const identity = JSON.stringify([
    entry.from,
    entry.when,
    entry.summary ?? null,
    entry.body,
  ]);
  return [
    "history",
    identity.length.toString(36),
    hashString(identity, 2166136261),
    hashString(identity, 0x9e3779b9),
  ].join(":");
}

function hashString(value: string, seed: number): string {
  let hash = seed;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function observeEventKey(event: NexusStreamRow): string {
  const streamEventId = event.streamEventId;
  const rowId = event.id ?? event.messageId;
  if (
    streamEventId !== null &&
    streamEventId !== undefined &&
    String(streamEventId)
  ) {
    return rowId !== null && rowId !== undefined && String(rowId)
      ? `${String(streamEventId)}:${String(rowId)}`
      : `stream:${String(streamEventId)}`;
  }
  if (rowId !== null && rowId !== undefined && String(rowId)) {
    return String(rowId);
  }
  return rowIdentity(event);
}

function transcriptPageMeta(
  page: NexusTranscriptPageWire,
): NexusTranscriptPageMeta {
  const before = page.cursors?.before;
  const after = page.cursors?.after;
  return {
    hasBefore: Boolean(page.has_before),
    hasAfter: Boolean(page.has_after),
    beforeCursor:
      before && typeof before.row_id === "string"
        ? { rowId: before.row_id, seq: before.seq ?? null }
        : null,
    afterCursor:
      after && typeof after.row_id === "string"
        ? { rowId: after.row_id, seq: after.seq ?? null }
        : null,
    headRootId: page.head?.root_id ?? null,
    headRevision: page.head?.revision ?? null,
  };
}

function sessionCursorKey(cursor: NexusStreamCursor): string {
  return `${cursor.rowId}\u0000${cursor.seq ?? ""}`;
}

function isMessageStreamAnchorInvalidation(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    message.includes("message stream anchor") &&
    (message.includes("stale") || message.includes("not found"))
  );
}

function sessionPageAdvances(
  anchor: NexusStreamCursor,
  rows: readonly NexusStreamRow[],
  page: NexusTranscriptPageMeta,
): boolean {
  if (rows.length === 0) return !page.hasAfter;
  const next = page.afterCursor;
  if (!next || sessionCursorKey(next) === sessionCursorKey(anchor))
    return false;
  if (
    anchor.seq !== null &&
    anchor.seq !== undefined &&
    next.seq !== null &&
    next.seq !== undefined &&
    next.seq <= anchor.seq
  ) {
    return false;
  }
  return true;
}

function sessionPageMovesBefore(
  anchor: NexusStreamCursor,
  rows: readonly NexusStreamRow[],
  page: NexusTranscriptPageMeta,
): boolean {
  if (rows.length === 0) return !page.hasBefore;
  const next = page.beforeCursor;
  if (!next || sessionCursorKey(next) === sessionCursorKey(anchor))
    return false;
  if (
    anchor.seq !== null &&
    anchor.seq !== undefined &&
    next.seq !== null &&
    next.seq !== undefined &&
    next.seq >= anchor.seq
  ) {
    return false;
  }
  return true;
}

function reconcilePactAndLiveRows(
  durableRows: readonly NexusStreamRow[],
  liveRows: readonly NexusStreamRow[],
): NexusStreamRow[] {
  const rows = new Map<string, NexusStreamRow>();
  for (const row of durableRows) rows.set(rowIdentity(row), row);
  // WebStream is the authoritative in-flight/newer overlay. Map replacement
  // keeps the durable row's chronological slot while applying the live redraw.
  for (const row of liveRows) rows.set(rowIdentity(row), row);
  return [...rows.values()];
}

function makeClientMessageId(target: string): string {
  return `lens:nexus:${target}:${Date.now().toString(36)}:${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function normalizeQueueSnapshot(
  target: string,
  value: unknown,
  observedTurnActive = false,
): NexusSessionStreamMutation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const wire = value as Record<string, unknown>;
  const rawCommands = Array.isArray(wire.commands) ? wire.commands : [];
  const commands: NexusQueueCommand[] = [];
  for (const raw of rawCommands.slice(0, 128)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const command = raw as Record<string, unknown>;
    if (typeof command.commandId !== "string") continue;
    if (!isQueueState(command.state)) continue;
    commands.push({
      commandId: command.commandId,
      ...(typeof command.clientMessageId === "string"
        ? { clientMessageId: command.clientMessageId }
        : {}),
      ...(typeof command.sessionId === "string"
        ? { sessionId: command.sessionId }
        : {}),
      text: typeof command.text === "string" ? command.text : "",
      state: command.state,
      ...(typeof command.mode === "string" ? { mode: command.mode } : {}),
      createdAt: finiteNumber(command.createdAt),
      revision: finiteNumber(command.revision),
      sequence: finiteNumber(command.seq ?? command.sequence),
      ...(typeof command.error === "string" ? { error: command.error } : {}),
    });
  }
  const capability = isRedirectMode(wire.steerCapability)
    ? wire.steerCapability
    : "none";
  return {
    session: target,
    runtimeSessionId:
      typeof wire.sessionId === "string" ? wire.sessionId : null,
    op: "queue_snapshot",
    commands,
    queueRevision: finiteNumber(wire.revision),
    queueSequence: finiteNumber(wire.seq),
    redirectMode: capability,
    // The queue snapshot can lag the live harness observer during a turn.
    // Busy wins until both daemon projections agree that the lane is idle.
    turnActive: observedTurnActive || wire.turnActive === true,
  };
}

function queueSnapshotSessionId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const sessionId = (value as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId ? sessionId : null;
}

function isSettledQueueMutationConflict(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    message.includes("no longer queued") ||
    message.includes("revision changed") ||
    message.includes("already settled")
  );
}

function isActiveTurnRequiredError(error: unknown): boolean {
  const message = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    message.includes("active_turn_required") ||
    (message.includes("no active turn") && message.includes("steer"))
  );
}

function sessionObserverKey(target: string, sessionId: string | null): string {
  return `${target}\u0000${sessionId ?? ""}`;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function isQueueState(value: unknown): value is NexusQueueState {
  return (
    value === "queued" ||
    value === "claimed" ||
    value === "started" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  );
}

function isQueueReceipt(value: unknown): value is NexusQueueReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Record<string, unknown>;
  return (
    typeof receipt.commandId === "string" &&
    isQueueState(receipt.state) &&
    receipt.state !== "saving" &&
    typeof receipt.revision === "number" &&
    Number.isFinite(receipt.revision) &&
    typeof receipt.seq === "number" &&
    Number.isFinite(receipt.seq)
  );
}

function isRedirectMode(value: unknown): value is NexusRedirectMode {
  return (
    value === "native_steer" ||
    value === "interrupt_and_send" ||
    value === "none"
  );
}

function makeClientCommandId(target: string): string {
  return `lens:nexuscmd:${target}:${Date.now().toString(36)}:${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

function normalizeReplies(entry: HistoryEntry): NexusReplyInfo | null {
  const replyObject =
    entry.replies && typeof entry.replies === "object"
      ? (entry.replies as Record<string, unknown>)
      : null;
  const count = numberValue(
    replyObject?.count ?? entry.replyCount ?? entry.reply_count,
  );
  if (!count || count <= 0) return null;
  const repliers = stringArray(
    replyObject?.repliers ??
      replyObject?.authors ??
      entry.replyAuthors ??
      entry.reply_authors ??
      entry.repliers,
  );
  const lastAt = numberValue(
    replyObject?.lastAt ??
      replyObject?.lastReplyAt ??
      replyObject?.last_reply_at ??
      entry.lastReplyAt ??
      entry.last_reply_at ??
      entry.lastAt,
  );
  return {
    count,
    repliers,
    lastAt: lastAt ?? null,
  };
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}
