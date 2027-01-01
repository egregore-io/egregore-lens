import { parseAcpModelCatalog, resolveHeadedActiveChoice, type AcpModelCatalog, type NativeChoice } from "./acpModelCatalog";

export type SessionModelBinding = Readonly<{
  gateway: string;
  agentId: string;
  sessionId: string;
  node?: string;
}>;

export type SessionModelOptionDescriptor = Readonly<{
  id: string;
  displayName: string;
  values?: readonly string[];
}>;

export type SessionModelDescriptor = Readonly<{
  id: string;
  displayName: string;
  providerId?: string | null;
  description?: string | null;
  options?: readonly SessionModelOptionDescriptor[];
}>;

export type AppliedSessionModel = Readonly<{
  catalogRevision: string;
  modelId: string;
  options?: Readonly<Record<string, string>>;
  runtimeId: string;
  adapterGeneration: string;
  nativeAckId: string;
}>;

export type SessionModelCatalog = Readonly<{
  agentId: string;
  sessionId: string;
  runtimeId: string;
  adapterGeneration: string;
  catalogRevision: string;
  availability: "selectable" | "unsupported" | "unavailable";
  models?: readonly SessionModelDescriptor[];
  active?: AppliedSessionModel | null;
  reason?: Readonly<{ code: number; message: string }> | null;
}>;

export type FrozenSessionModelSelection = Readonly<{
  catalogRevision: string;
  modelId: string;
  options?: Readonly<Record<string, string>>;
  expectedSessionId: string;
  expectedRuntimeId: string;
  expectedAdapterGeneration: string;
}>;

export type DesiredSessionModelSelection = Readonly<{
  catalogRevision: string;
  modelId: string;
  options?: Readonly<Record<string, string>>;
}>;

export type ConfiguredPromptError = Readonly<{
  code: number;
  message: string;
}>;

export type NexusPromptResponse = Readonly<{
  delivered: boolean;
  appliedModel?: AppliedSessionModel;
}>;

export type NexusSteerResponse = Readonly<{
  accepted: boolean;
  delivery: "steered" | "fallback_started" | "interrupted_and_started";
  turnId?: string;
}>;

export type FrozenSessionModelPrompt = Readonly<{
  clientMessageId: string;
  text: string;
  selection: FrozenSessionModelSelection;
}>;

export type RetrySessionModelPrompt = FrozenSessionModelPrompt &
  Readonly<{ error: ConfiguredPromptError }>;

export type NexusTerminalCommandReceipt = Readonly<{
  commandKind: string;
  commandId: string;
  clientId: string;
  sessionId: string;
  state: "completed" | "failed";
  revision: number;
  seq: number;
  callerId: string;
  callerKind: string;
  callerName: string;
  callerSessionId: string;
  callerAgentId?: string;
  callerPrincipalId?: string;
  result?: unknown;
  error?: ConfiguredPromptError;
}>;

export type NativeModelSwitchRequest = Readonly<{
  id: number; runtimeId: string; revision: number; modelId: string; configId?: string; effort?: string;
  /** Display-only label from the accepted offer, retained across rereads. */
  modelLabel?: string;
  wait?: import("./acpModelCatalog").NativeSwitchWait;
  nativeSendObserved?: true;
  feedbackDismissed?: true;
  reportBaseline?: number;
  firstMismatchAt?: number;
  failureReason?: "catalog_changed" | "model_not_found" | "gateway_off";
  nativeRequestId?: number; nativeBindingId?: string; offerBindingId?: string; afterNativeRequestId: number;
  observedAfter: number; status: "unchanged" | "sending" | "pending" | "unknown" | "not-sent" | "rejected";
}>;

/** Only a proven terminal outcome allows another explicit choice. */
export function nativeSwitchSettled(status?: NativeModelSwitchRequest["status"]): boolean {
  return status === "not-sent" || status === "rejected" || status === "unchanged";
}

export type SessionModelSnapshot = Readonly<{
  heldChoice?: Readonly<{ scope: string; id: string; label: string }>;
  nativeSwitch?: NativeModelSwitchRequest;
  catalog: SessionModelCatalog | null;
  acpCatalog?: AcpModelCatalog;
  catalogError?: string;
  desired: DesiredSessionModelSelection | null;
  reportedActive: AppliedSessionModel | null;
  retryDraft: RetrySessionModelPrompt | null;
}>;

export const INVALID_SESSION_MODEL_CATALOG = "Nexus returned an invalid exact-session model catalog";

export const EMPTY_SESSION_MODEL_SNAPSHOT: SessionModelSnapshot = Object.freeze(
  {
    catalog: null,
    desired: null,
    reportedActive: null,
    retryDraft: null,
  },
);
const MAX_MODEL_STATE_BINDINGS = 128;
const MAX_PENDING_PROMPTS = 128;
const MAX_MODEL_ID_BYTES = 256;
const MAX_MODEL_TEXT_BYTES = 1024;
const MAX_CATALOG_MODELS = 1024;
const MAX_MODEL_OPTIONS = 64;
const MAX_OPTION_VALUES = 64;
const encoder = new TextEncoder();

export class NexusSessionModelState {
  private records = new Map<string, SessionModelSnapshot>();
  private nativeSwitchSequence = 0;
  private pending = new Map<string, FrozenSessionModelPrompt>();
  private pendingCallerScope = "";
  private retryPending = new Set<string>();
  private rejectedCatalogGenerations = new Map<string, string>();
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot(binding: SessionModelBinding): SessionModelSnapshot {
    return (
      this.records.get(bindingKey(binding)) ?? EMPTY_SESSION_MODEL_SNAPSHOT
    );
  }

  replaceHeldChoice(
    binding: SessionModelBinding,
    expected: SessionModelSnapshot,
    choice?: SessionModelSnapshot["heldChoice"],
  ): boolean {
    if (this.getSnapshot(binding) !== expected) return false;
    this.commit(binding, { ...expected, heldChoice: choice });
    return true;
  }

  /** Keep bounded frozen originals, but never reuse another caller's claim. */
  invalidateCallerCorrelations(): void {
    this.pendingCallerScope = crypto.randomUUID();
    this.retryPending.clear();
    for (const [key, snapshot] of this.records) {
      if (snapshot.retryDraft || snapshot.heldChoice)
        this.records.set(key, deepFreeze({ ...snapshot, retryDraft: null, heldChoice: undefined }));
    }
    this.notify();
  }

  isSelectable(binding: SessionModelBinding): boolean {
    const catalog = this.getSnapshot(binding).catalog;
    return (
      catalog?.availability === "selectable" && Boolean(catalog.models?.length)
    );
  }

  replaceBinding(
    previous: SessionModelBinding | null,
    next: SessionModelBinding | null,
  ): void {
    if (previous && (!next || bindingKey(previous) !== bindingKey(next))) {
      this.discard(previous);
    }
    if (!next) return;
    this.ensure(next);
  }

  replaceCatalog(
    binding: SessionModelBinding,
    value: unknown,
    loadError?: string,
  ): boolean {
    const current = this.getSnapshot(binding);
    const payload = record(value);
    const versioned = payload !== null && "version" in payload;
    if (versioned && validBinding(binding)) {
      const acpCatalog = parseAcpModelCatalog(payload, binding);
      if (acpCatalog) {
        this.commit(binding, {
          catalog: null, acpCatalog, desired: null,
          ...reconcileNativeSwitch(current.nativeSwitch, acpCatalog),
          reportedActive: current.reportedActive, retryDraft: current.retryDraft,
        });
        return true;
      }
    }
    const catalog = versioned ? null : parseSessionModelCatalog(value, binding);
    if (!catalog && loadError && value == null && (current.acpCatalog || current.catalog)) {
      // A failed read is not new evidence: keep the last good catalog (and the
      // display names it carries) and only record why the refresh failed.
      this.commit(binding, { ...current, catalogError: loadError });
      return false;
    }
    if (!catalog) {
      this.commit(binding, {
        catalog: null,
        catalogError: loadError || INVALID_SESSION_MODEL_CATALOG,
        ...(current.nativeSwitch ? { nativeSwitch: current.nativeSwitch } : {}),
        desired: null,
        reportedActive: current.reportedActive,
        retryDraft: current.retryDraft,
      });
      return false;
    }
    const rejectedGeneration = catalogGenerationKey(catalog);
    if (
      this.rejectedCatalogGenerations.get(bindingKey(binding)) ===
      rejectedGeneration
    ) {
      this.commit(binding, {
        catalog: null,
        catalogError: INVALID_SESSION_MODEL_CATALOG,
        desired: null,
        reportedActive: current.reportedActive,
        retryDraft: current.retryDraft,
      });
      return false;
    }
    const revisionChanged =
      current.catalog?.catalogRevision !== catalog.catalogRevision ||
      current.catalog?.runtimeId !== catalog.runtimeId ||
      current.catalog?.adapterGeneration !== catalog.adapterGeneration;
    if (
      current.catalog &&
      !revisionChanged &&
      JSON.stringify(current.catalog) !== JSON.stringify(catalog)
    ) {
      this.rejectedCatalogGenerations.set(
        bindingKey(binding),
        rejectedGeneration,
      );
      this.commit(binding, {
        catalog: null,
        catalogError: INVALID_SESSION_MODEL_CATALOG,
        desired: null,
        reportedActive: current.reportedActive,
        retryDraft: current.retryDraft,
      });
      return false;
    }
    this.rejectedCatalogGenerations.delete(bindingKey(binding));
    const selectable =
      catalog.availability === "selectable" && Boolean(catalog.models?.length);
    this.commit(binding, {
      catalog,
      desired: selectable && !revisionChanged ? current.desired : null,
      reportedActive: current.reportedActive,
      retryDraft: current.retryDraft,
    });
    return true;
  }

  beginNativeSwitch(binding: SessionModelBinding, choice: NativeChoice, effort?: string): NativeModelSwitchRequest | null {
    const snapshot = this.getSnapshot(binding);
    const catalog = snapshot.acpCatalog;
    const offered = choice.offerKey && catalog?.choices.find(value => value.id === choice.id && value.offerKey === choice.offerKey);
    if (!catalog || (snapshot.nativeSwitch && !nativeSwitchSettled(snapshot.nativeSwitch.status))
      || !offered
      || (effort !== undefined && !choice.efforts?.includes(effort))) return null;
    const request: NativeModelSwitchRequest = {
      id: ++this.nativeSwitchSequence, runtimeId: catalog.runtimeId, revision: catalog.revision,
      modelId: choice.id, modelLabel: offered.label,
      ...(catalog.nativeBindingId ? { offerBindingId: catalog.nativeBindingId } : {}), ...(choice.configId ? { configId: choice.configId } : {}), ...(effort ? { effort } : {}),
      reportBaseline: catalog.reported?.observedAt,
      afterNativeRequestId: Math.max(0, ...switchObservations(catalog).map(fact => fact.requestId ?? 0)),
      observedAfter: Math.max(-Infinity, ...switchObservations(catalog).map(fact => fact.observedAt)),
      status: "sending",
    };
    this.commit(binding, { ...snapshot, nativeSwitch: request });
    return request;
  }

  dismissSelectionError(binding: SessionModelBinding, id: number): void {
    const current = this.getSnapshot(binding);
    if (current.nativeSwitch?.id !== id || current.nativeSwitch.feedbackDismissed) return;
    this.commit(binding, { ...current, nativeSwitch: { ...current.nativeSwitch, feedbackDismissed: true } });
  }

  bindNativeMutationReceipt(binding: SessionModelBinding, id: number, value: unknown): void {
    const snapshot = this.getSnapshot(binding);
    const request = snapshot.nativeSwitch;
    const proof = record(value);
    if (!request || request.id !== id || nativeSwitchSettled(request.status) || request.configId
      || !proof || !Number.isSafeInteger(proof.requestId) || Number(proof.requestId) < 1
      || typeof proof.bindingId !== "string" || !proof.bindingId.trim() || proof.bindingId.length > 256
      || (request.offerBindingId !== undefined && proof.bindingId !== request.offerBindingId)
      || proof.modelId !== request.modelId || (request.effort !== undefined && proof.effort !== request.effort)) return;
    const correlated = { ...request, nativeRequestId: Number(proof.requestId), nativeBindingId: proof.bindingId };
    const { nativeSwitch: _previous, ...current } = snapshot;
    // A stream/catalog update may precede this RPC result. Reconsider retained
    // evidence as soon as the mutation's own receipt establishes ownership.
    this.commit(binding, { ...current, ...(snapshot.acpCatalog
      ? reconcileNativeSwitch(correlated, snapshot.acpCatalog) : { nativeSwitch: correlated }) });
  }

  acceptNativeConfiguredReceipt(binding: SessionModelBinding, id: number, value: unknown): void {
    const snapshot = this.getSnapshot(binding);
    const request = snapshot.nativeSwitch;
    const proof = record(value);
    if (!request || request.id !== id || nativeSwitchSettled(request.status) || !request.configId
      || !proof || proof.configId !== request.configId || proof.value !== request.modelId) return;
    const { nativeSwitch: _retired, ...current } = snapshot;
    this.commit(binding, current);
  }

  settleNativeSwitch(binding: SessionModelBinding, id: number, status: "pending" | "unknown" | "not-sent" | "rejected", failureReason?: "catalog_changed" | "gateway_off"): void {
    const snapshot = this.getSnapshot(binding);
    if (snapshot.nativeSwitch?.id !== id) return;
    if (nativeSwitchSettled(snapshot.nativeSwitch.status)) return;
    if (status === "pending" && snapshot.nativeSwitch.status !== "sending" && snapshot.nativeSwitch.status !== "pending") return;
    this.commit(binding, { ...snapshot, nativeSwitch: { ...snapshot.nativeSwitch, status, ...(failureReason && { failureReason }) } });
  }

  /** Retire one native switch begun under a viewer that is no longer
   * current. It claims neither success nor rejection and is never replayed. */
  retireNativeSwitch(binding: SessionModelBinding, id: number): void {
    const snapshot = this.getSnapshot(binding);
    if (snapshot.nativeSwitch?.id !== id) return;
    const { nativeSwitch: _retired, ...rest } = snapshot;
    this.commit(binding, rest);
  }

  setDesired(
    binding: SessionModelBinding,
    value: DesiredSessionModelSelection | null,
  ): boolean {
    const current = this.getSnapshot(binding);
    if (value === null) {
      this.commit(binding, { ...current, desired: null });
      return true;
    }
    const desired = parseDesiredSelection(value, current.catalog);
    if (!desired) return false;
    this.commit(binding, { ...current, desired });
    return true;
  }

  freezePrompt(
    binding: SessionModelBinding,
    input: Readonly<{ clientMessageId: string; text: string }>,
  ): FrozenSessionModelPrompt | null {
    const desired = this.getSnapshot(binding).desired;
    if (!desired || !validId(input.clientMessageId) || !input.text) return null;
    const catalog = this.getSnapshot(binding).catalog;
    if (!catalog) return null;
    const frozen = deepFreeze({
      clientMessageId: input.clientMessageId,
      text: input.text,
      selection: {
        catalogRevision: desired.catalogRevision,
        modelId: desired.modelId,
        ...(desired.options ? { options: { ...desired.options } } : {}),
        expectedSessionId: binding.sessionId,
        expectedRuntimeId: catalog.runtimeId,
        expectedAdapterGeneration: catalog.adapterGeneration,
      },
    });
    const key = pendingKey(
      binding,
      input.clientMessageId,
      this.pendingCallerScope,
    );
    if (this.pending.size >= MAX_PENDING_PROMPTS && !this.pending.has(key)) {
      const oldest = [...this.pending.keys()].find(
        (candidate) => !this.retryPending.has(candidate),
      );
      if (!oldest) return null;
      this.pending.delete(oldest);
    }
    this.pending.set(key, frozen);
    return frozen;
  }

  freezeRetry(
    binding: SessionModelBinding,
    clientMessageId: string,
  ): FrozenSessionModelPrompt | null {
    const current = this.getSnapshot(binding);
    const retryDraft = current.retryDraft;
    const catalog = current.catalog;
    const key = pendingKey(binding, clientMessageId, this.pendingCallerScope);
    if (
      !retryDraft ||
      !catalog ||
      !validBinding(binding) ||
      !validId(clientMessageId) ||
      clientMessageId === retryDraft.clientMessageId ||
      this.pending.has(key) ||
      this.hasRetryClaim(binding) ||
      this.pending.size >= MAX_PENDING_PROMPTS ||
      !selectionMatchesCatalog(retryDraft.selection, binding, catalog)
    ) {
      return null;
    }
    const frozen = deepFreeze({
      clientMessageId,
      text: retryDraft.text,
      selection: {
        catalogRevision: retryDraft.selection.catalogRevision,
        modelId: retryDraft.selection.modelId,
        ...(retryDraft.selection.options
          ? { options: { ...retryDraft.selection.options } }
          : {}),
        expectedSessionId: retryDraft.selection.expectedSessionId,
        expectedRuntimeId: retryDraft.selection.expectedRuntimeId,
        expectedAdapterGeneration:
          retryDraft.selection.expectedAdapterGeneration,
      },
    });
    this.pending.set(key, frozen);
    this.retryPending.add(key);
    return frozen;
  }

  isFrozenPromptPending(
    binding: SessionModelBinding,
    frozen: FrozenSessionModelPrompt,
  ): boolean {
    return (
      this.pending.get(
        pendingKey(binding, frozen.clientMessageId, this.pendingCallerScope),
      ) === frozen
    );
  }

  cancelFrozenPrompt(
    binding: SessionModelBinding,
    frozen: FrozenSessionModelPrompt,
  ): boolean {
    const key = pendingKey(
      binding,
      frozen.clientMessageId,
      this.pendingCallerScope,
    );
    if (this.pending.get(key) !== frozen) return false;
    this.pending.delete(key);
    this.retryPending.delete(key);
    return true;
  }

  rollbackRetry(
    binding: SessionModelBinding,
    clientMessageId: string,
  ): boolean {
    const key = pendingKey(binding, clientMessageId, this.pendingCallerScope);
    if (!this.retryPending.delete(key)) return false;
    this.pending.delete(key);
    return true;
  }

  markRetryQueued(
    binding: SessionModelBinding,
    clientMessageId: string,
  ): boolean {
    const key = pendingKey(binding, clientMessageId, this.pendingCallerScope);
    const retryDraft = this.getSnapshot(binding).retryDraft;
    const frozen = this.pending.get(key);
    if (
      !this.retryPending.has(key) ||
      !retryDraft ||
      !frozen ||
      frozen.text !== retryDraft.text ||
      !selectionsEqual(frozen.selection, retryDraft.selection)
    ) {
      return false;
    }
    this.commit(binding, {
      ...this.getSnapshot(binding),
      retryDraft: null,
    });
    return true;
  }

  acceptReceipt(binding: SessionModelBinding, value: unknown): boolean {
    const terminal = parseTerminalCommandReceipt(value);
    const receipt = terminal ? parsePromptReceipt(terminal) : null;
    if (
      !receipt ||
      receipt.commandKind !== "harness.prompt" ||
      receipt.sessionId !== binding.sessionId
    ) {
      return false;
    }
    const current = this.getSnapshot(binding);
    const pendingKeyValue = pendingKey(
      binding,
      receipt.clientId,
      this.pendingCallerScope,
    );
    const frozen = this.pending.get(pendingKeyValue) ?? null;
    const wasRetry = this.retryPending.has(pendingKeyValue);
    if (receipt.state === "failed") {
      if (!frozen || !receipt.error) return false;
      this.pending.delete(pendingKeyValue);
      this.retryPending.delete(pendingKeyValue);
      this.commit(binding, {
        ...current,
        // A durable failure is not proof that native execution had no effect.
        // Keep desired selection, but never manufacture fresh-ID retry authority.
        retryDraft:
          wasRetry || current.retryDraft?.clientMessageId === receipt.clientId
            ? null
            : current.retryDraft,
      });
      return true;
    }
    const applied = receipt.result?.appliedModel;
    if (!applied) return this.retireTerminal(binding, receipt.clientId);
    const catalog = current.catalog;
    if (frozen) {
      if (!appliedMatchesSelection(applied, frozen.selection)) return false;
    } else {
      const appliedDescriptor = catalog?.models?.find(
        (model) => model.id === applied.modelId,
      );
      if (
        !catalog ||
        catalog.availability !== "selectable" ||
        !appliedDescriptor ||
        !optionsMatchDescriptor(applied.options ?? {}, appliedDescriptor) ||
        applied.catalogRevision !== catalog.catalogRevision ||
        applied.runtimeId !== catalog.runtimeId ||
        applied.adapterGeneration !== catalog.adapterGeneration
      ) {
        return false;
      }
    }
    this.pending.delete(pendingKeyValue);
    this.retryPending.delete(pendingKeyValue);
    this.commit(binding, {
      ...current,
      reportedActive: applied,
      retryDraft:
        wasRetry || current.retryDraft?.clientMessageId === receipt.clientId
          ? null
          : current.retryDraft,
    });
    return true;
  }

  retireTerminal(
    binding: SessionModelBinding,
    clientMessageId: string,
  ): boolean {
    const key = pendingKey(binding, clientMessageId, this.pendingCallerScope);
    if (!this.pending.delete(key)) return false;
    const wasRetry = this.retryPending.delete(key);
    const current = this.getSnapshot(binding);
    this.commit(binding, {
      ...current,
      retryDraft:
        wasRetry || current.retryDraft?.clientMessageId === clientMessageId
          ? null
          : current.retryDraft,
    });
    return true;
  }

  discard(binding: SessionModelBinding): void {
    const key = bindingKey(binding);
    const removed = this.records.delete(key);
    const tombstoneRemoved = this.rejectedCatalogGenerations.delete(key);
    const pendingRemoved = this.clearPending(binding);
    if (removed || tombstoneRemoved || pendingRemoved) this.notify();
  }

  clear(): void {
    if (
      this.records.size === 0 &&
      this.pending.size === 0 &&
      this.retryPending.size === 0 &&
      this.rejectedCatalogGenerations.size === 0
    ) {
      return;
    }
    this.records.clear();
    this.pending.clear();
    this.retryPending.clear();
    this.rejectedCatalogGenerations.clear();
    this.notify();
  }

  private ensure(binding: SessionModelBinding): void {
    const key = bindingKey(binding);
    if (this.records.has(key)) return;
    if (this.records.size >= MAX_MODEL_STATE_BINDINGS) {
      const oldest = this.records.keys().next().value;
      if (typeof oldest === "string") {
        this.records.delete(oldest);
        this.rejectedCatalogGenerations.delete(oldest);
        this.clearPendingPrefix(oldest);
      }
    }
    this.records.set(key, EMPTY_SESSION_MODEL_SNAPSHOT);
  }

  private commit(
    binding: SessionModelBinding,
    snapshot: SessionModelSnapshot,
  ): void {
    // Catalog replacements rebuild the snapshot while the same binding is busy.
    const heldChoice = this.getSnapshot(binding).heldChoice;
    if (heldChoice && !("heldChoice" in snapshot)) snapshot = { ...snapshot, heldChoice };
    // Reports may arrive before or after the RPC outcome. Compare against
    // the previous observation on this runtime, never the client clock.
    const request = snapshot.nativeSwitch;
    const catalog = snapshot.acpCatalog;
    const report = catalog?.reported;
    if (request && (request.status === "unknown" || request.status === "unchanged") &&
        catalog?.backend === "headed" && report && request.runtimeId === catalog.runtimeId &&
        report.observedAt > (request.reportBaseline ?? -Infinity)) {
      const active = resolveHeadedActiveChoice(catalog, report.modelId);
      const model = active?.choice.id ?? report.modelId;
      const effort = report.effort ?? (active && report.modelId === active.choice.id + "-" + active.effort
        ? active.effort : undefined);
      if (model === request.modelId && (!request.effort || request.effort === effort)) {
        const { nativeSwitch: _done, ...rest } = snapshot;
        snapshot = rest;
      } else if (request.status === "unknown" && !request.nativeSendObserved &&
          (active || catalog.choices.some(choice => choice.id === request.modelId && choice.resolvedModelId &&
            choice.resolvedModelId !== report.modelId && report.choiceId === choice.id)) &&
          (model !== request.modelId || effort)) {
        // The first report read after a timeout may predate the pick. Only
        // a subsequent observation can reopen the picker for an explicit try.
        if (request.firstMismatchAt === undefined) {
          snapshot = { ...snapshot, nativeSwitch: { ...request, firstMismatchAt: report.observedAt } };
        } else if (report.observedAt > request.firstMismatchAt) {
          snapshot = { ...snapshot, nativeSwitch: { ...request, status: "unchanged", feedbackDismissed: undefined } };
        }
      }
    }
    this.ensure(binding);
    this.records.delete(bindingKey(binding));
    this.records.set(bindingKey(binding), deepFreeze(snapshot));
    this.notify();
  }

  private clearPending(binding: SessionModelBinding): boolean {
    return this.clearPendingPrefix(bindingKey(binding));
  }

  private hasRetryClaim(binding: SessionModelBinding): boolean {
    const prefix = `${bindingKey(binding)}\u0000${this.pendingCallerScope}\u0000`;
    for (const key of this.retryPending) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  private clearPendingPrefix(bindingKeyValue: string): boolean {
    const prefix = `${bindingKeyValue}\u0000`;
    let removed = false;
    for (const key of this.pending.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.pending.delete(key);
      this.retryPending.delete(key);
      removed = true;
    }
    for (const key of this.retryPending) {
      if (!key.startsWith(prefix)) continue;
      this.retryPending.delete(key);
      removed = true;
    }
    return removed;
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

export function parseTerminalCommandReceipt(
  value: unknown,
): NexusTerminalCommandReceipt | null {
  const receipt = record(value);
  if (!receipt) return null;
  if (
    !validId(receipt.commandKind) ||
    !validId(receipt.commandId) ||
    !validId(receipt.clientId) ||
    !validId(receipt.sessionId) ||
    (receipt.state !== "completed" && receipt.state !== "failed") ||
    !validCounter(receipt.revision) ||
    !validCounter(receipt.seq)
  ) {
    return null;
  }
  if (
    !validId(receipt.callerId) ||
    !validId(receipt.callerKind) ||
    !validId(receipt.callerName) ||
    !validId(receipt.callerSessionId)
  ) {
    return null;
  }
  const optionalAuthority = optionalStringFields(receipt, [
    "callerAgentId",
    "callerPrincipalId",
  ]);
  if (!optionalAuthority) return null;
  const expectedCallerId =
    typeof optionalAuthority.callerAgentId === "string"
      ? optionalAuthority.callerAgentId
      : receipt.callerSessionId;
  if (receipt.callerId !== expectedCallerId) return null;
  const base = {
    commandKind: receipt.commandKind,
    commandId: receipt.commandId,
    clientId: receipt.clientId,
    sessionId: receipt.sessionId,
    state: receipt.state,
    revision: receipt.revision,
    seq: receipt.seq,
    callerId: receipt.callerId,
    callerKind: receipt.callerKind,
    callerName: receipt.callerName,
    callerSessionId: receipt.callerSessionId,
    ...optionalAuthority,
  };
  if (receipt.state === "completed") {
    if ("error" in receipt) return null;
    const result = parseCompletedCommandResult(
      receipt.commandKind,
      Object.hasOwn(receipt, "result"),
      receipt.result,
    );
    if (result === INVALID_JSON) return null;
    return deepFreeze({
      ...base,
      state: "completed" as const,
      ...(result === undefined ? {} : { result }),
    });
  }
  if ("result" in receipt) return null;
  const error = record(receipt.error);
  if (
    !error ||
    Object.keys(error).length !== 2 ||
    !Object.hasOwn(error, "code") ||
    !Object.hasOwn(error, "message") ||
    !Number.isInteger(error.code) ||
    (error.code as number) < -(2 ** 31) ||
    (error.code as number) > 2 ** 31 - 1 ||
    typeof error.message !== "string" ||
    !error.message ||
    byteLength(error.message) > MAX_MODEL_TEXT_BYTES
  ) {
    return null;
  }
  return deepFreeze({
    ...base,
    state: "failed" as const,
    error: { code: error.code as number, message: error.message },
  });
}

type PromptTerminalReceipt = Omit<
  NexusTerminalCommandReceipt,
  "commandKind" | "result"
> &
  Readonly<{
    commandKind: "harness.prompt";
    result?: Readonly<{
      delivered: boolean;
      appliedModel?: AppliedSessionModel;
    }>;
  }>;

function parsePromptReceipt(
  receipt: NexusTerminalCommandReceipt,
): PromptTerminalReceipt | null {
  if (receipt.commandKind !== "harness.prompt") return null;
  if (receipt.state === "failed") {
    return receipt as PromptTerminalReceipt;
  }
  const result = parsePromptResponse(receipt.result);
  if (!result) return null;
  return deepFreeze({
    ...receipt,
    commandKind: "harness.prompt" as const,
    result,
  });
}

function parseCompletedCommandResult(
  commandKind: string,
  hasResult: boolean,
  value: unknown,
): NexusPromptResponse | NexusSteerResponse | undefined | typeof INVALID_JSON {
  if (commandKind === "harness.prompt") {
    if (!hasResult) return INVALID_JSON;
    return parsePromptResponse(value) ?? INVALID_JSON;
  }
  if (commandKind === "harness.steer") {
    if (!hasResult) return INVALID_JSON;
    return parseSteerResponse(value) ?? INVALID_JSON;
  }
  return hasResult ? INVALID_JSON : undefined;
}

function parsePromptResponse(value: unknown): NexusPromptResponse | null {
  const result = record(value);
  if (
    !result ||
    typeof result.delivered !== "boolean" ||
    Object.keys(result).some(
      (key) => key !== "delivered" && key !== "appliedModel",
    )
  ) {
    return null;
  }
  const appliedModel =
    "appliedModel" in result
      ? parseAppliedModel(result.appliedModel)
      : undefined;
  if ("appliedModel" in result && !appliedModel) return null;
  return deepFreeze({
    delivered: result.delivered,
    ...(appliedModel ? { appliedModel } : {}),
  });
}

const STEER_DELIVERIES = new Set([
  "steered",
  "fallback_started",
  "interrupted_and_started",
]);

function parseSteerResponse(value: unknown): NexusSteerResponse | null {
  const result = record(value);
  if (
    !result ||
    typeof result.accepted !== "boolean" ||
    typeof result.delivery !== "string" ||
    !STEER_DELIVERIES.has(result.delivery) ||
    Object.keys(result).some(
      (key) => key !== "accepted" && key !== "delivery" && key !== "turnId",
    ) ||
    ("turnId" in result && !validId(result.turnId))
  ) {
    return null;
  }
  return deepFreeze({
    accepted: result.accepted,
    delivery: result.delivery as NexusSteerResponse["delivery"],
    ...("turnId" in result ? { turnId: result.turnId as string } : {}),
  });
}

function parseSessionModelCatalog(
  value: unknown,
  binding: SessionModelBinding,
): SessionModelCatalog | null {
  const catalog = record(value);
  if (
    !validBinding(binding) ||
    catalog?.agentId !== binding.agentId ||
    catalog.sessionId !== binding.sessionId ||
    !validId(catalog.runtimeId) ||
    !validId(catalog.adapterGeneration) ||
    !validId(catalog.catalogRevision) ||
    (catalog.availability !== "selectable" &&
      catalog.availability !== "unsupported" &&
      catalog.availability !== "unavailable")
  ) {
    return null;
  }
  if ("models" in catalog && !Array.isArray(catalog.models)) return null;
  const rawModels = Array.isArray(catalog.models) ? catalog.models : [];
  if (
    rawModels.length > MAX_CATALOG_MODELS ||
    (catalog.availability === "selectable" && rawModels.length === 0) ||
    (catalog.availability !== "selectable" && rawModels.length > 0)
  ) {
    return null;
  }
  const models: SessionModelDescriptor[] = [];
  const modelIds = new Set<string>();
  for (const rawModel of rawModels) {
    const model = parseModel(rawModel);
    if (!model || modelIds.has(model.id)) return null;
    modelIds.add(model.id);
    models.push(model);
  }
  let active: AppliedSessionModel | null | undefined;
  if ("active" in catalog) {
    active = catalog.active === null ? null : parseAppliedModel(catalog.active);
    if (
      (catalog.active !== null && !active) ||
      (active &&
        (active.catalogRevision !== catalog.catalogRevision ||
          active.runtimeId !== catalog.runtimeId ||
          active.adapterGeneration !== catalog.adapterGeneration))
    ) {
      return null;
    }
  }
  let reason: Readonly<{ code: number; message: string }> | null | undefined;
  if ("reason" in catalog) {
    reason = catalog.reason === null ? null : parseReason(catalog.reason);
    if (catalog.reason !== null && !reason) return null;
  }
  return deepFreeze({
    agentId: binding.agentId,
    sessionId: binding.sessionId,
    runtimeId: catalog.runtimeId,
    adapterGeneration: catalog.adapterGeneration,
    catalogRevision: catalog.catalogRevision,
    availability: catalog.availability,
    ...("models" in catalog ? { models } : {}),
    ...("active" in catalog ? { active } : {}),
    ...("reason" in catalog ? { reason } : {}),
  });
}

function parseDesiredSelection(
  value: unknown,
  catalog: SessionModelCatalog | null,
): DesiredSessionModelSelection | null {
  const selection = record(value);
  if (
    !catalog ||
    catalog.availability !== "selectable" ||
    !selection ||
    selection.catalogRevision !== catalog.catalogRevision ||
    !validId(selection.modelId)
  ) {
    return null;
  }
  const model = catalog.models?.find(
    (candidate) => candidate.id === selection.modelId,
  );
  const options = parseSelectionOptions(selection.options);
  if (!model || !options || !optionsMatchDescriptor(options, model))
    return null;
  return deepFreeze({
    catalogRevision: catalog.catalogRevision,
    modelId: selection.modelId,
    ...(Object.keys(options).length > 0 ? { options } : {}),
  });
}

function parseModel(value: unknown): SessionModelDescriptor | null {
  const model = record(value);
  if (
    !model ||
    !validId(model.id) ||
    typeof model.displayName !== "string" ||
    !model.displayName ||
    byteLength(model.displayName) > MAX_MODEL_TEXT_BYTES
  ) {
    return null;
  }
  if ("options" in model && !Array.isArray(model.options)) return null;
  const rawOptions = Array.isArray(model.options) ? model.options : [];
  if (rawOptions.length > MAX_MODEL_OPTIONS) return null;
  const options: SessionModelOptionDescriptor[] = [];
  const optionIds = new Set<string>();
  for (const rawOption of rawOptions) {
    const option = record(rawOption);
    if (
      !option ||
      !validId(option.id) ||
      optionIds.has(option.id) ||
      typeof option.displayName !== "string" ||
      !option.displayName ||
      byteLength(option.displayName) > MAX_MODEL_TEXT_BYTES ||
      ("values" in option && !Array.isArray(option.values))
    ) {
      return null;
    }
    const values = Array.isArray(option.values) ? option.values : [];
    if (
      values.length > MAX_OPTION_VALUES ||
      values.some((entry) => !validId(entry)) ||
      new Set(values).size !== values.length
    ) {
      return null;
    }
    optionIds.add(option.id);
    options.push(
      deepFreeze({
        id: option.id,
        displayName: option.displayName,
        ...("values" in option ? { values: [...values] as string[] } : {}),
      }),
    );
  }
  if (
    ("providerId" in model &&
      model.providerId !== null &&
      !validId(model.providerId)) ||
    ("description" in model &&
      model.description !== null &&
      (typeof model.description !== "string" ||
        byteLength(model.description) > MAX_MODEL_TEXT_BYTES))
  ) {
    return null;
  }
  return deepFreeze({
    id: model.id,
    displayName: model.displayName,
    ...("providerId" in model
      ? { providerId: model.providerId as string | null }
      : {}),
    ...("description" in model
      ? { description: model.description as string | null }
      : {}),
    ...("options" in model ? { options } : {}),
  });
}

function parseAppliedModel(value: unknown): AppliedSessionModel | null {
  const applied = record(value);
  if (
    !applied ||
    !validId(applied.catalogRevision) ||
    !validId(applied.modelId) ||
    !validId(applied.runtimeId) ||
    !validId(applied.adapterGeneration) ||
    !validId(applied.nativeAckId)
  ) {
    return null;
  }
  const options = parseSelectionOptions(applied.options);
  if (!options) return null;
  return deepFreeze({
    catalogRevision: applied.catalogRevision,
    modelId: applied.modelId,
    ...("options" in applied ? { options } : {}),
    runtimeId: applied.runtimeId,
    adapterGeneration: applied.adapterGeneration,
    nativeAckId: applied.nativeAckId,
  });
}

function parseReason(
  value: unknown,
): Readonly<{ code: number; message: string }> | null {
  if (value === null) return null;
  const reason = record(value);
  if (
    !reason ||
    !Number.isInteger(reason.code) ||
    (reason.code as number) < -(2 ** 31) ||
    (reason.code as number) > 2 ** 31 - 1 ||
    typeof reason.message !== "string" ||
    !reason.message ||
    byteLength(reason.message) > MAX_MODEL_TEXT_BYTES
  ) {
    return null;
  }
  return deepFreeze({ code: reason.code as number, message: reason.message });
}

function parseSelectionOptions(
  value: unknown,
): Readonly<Record<string, string>> | null {
  if (value === undefined) return Object.freeze({});
  const options = record(value);
  if (!options || Object.keys(options).length > MAX_MODEL_OPTIONS) return null;
  const parsed: Record<string, string> = {};
  for (const [key, option] of Object.entries(options)) {
    if (!validId(key) || !validId(option)) return null;
    parsed[key] = option;
  }
  return deepFreeze(parsed);
}

function optionsMatchDescriptor(
  options: Readonly<Record<string, string>>,
  model: SessionModelDescriptor,
): boolean {
  const descriptors = new Map(
    (model.options ?? []).map((option) => [option.id, option]),
  );
  for (const [key, value] of Object.entries(options)) {
    const descriptor = descriptors.get(key);
    if (!descriptor) return false;
    if (descriptor.values?.length && !descriptor.values.includes(value)) {
      return false;
    }
  }
  return true;
}

function appliedMatchesSelection(
  applied: AppliedSessionModel,
  selection: FrozenSessionModelSelection,
): boolean {
  return (
    applied.catalogRevision === selection.catalogRevision &&
    applied.modelId === selection.modelId &&
    applied.runtimeId === selection.expectedRuntimeId &&
    applied.adapterGeneration === selection.expectedAdapterGeneration &&
    optionsEqual(applied.options ?? {}, selection.options ?? {})
  );
}

function selectionMatchesCatalog(
  selection: FrozenSessionModelSelection,
  binding: SessionModelBinding,
  catalog: SessionModelCatalog,
): boolean {
  if (
    catalog.availability !== "selectable" ||
    selection.expectedSessionId !== binding.sessionId ||
    selection.catalogRevision !== catalog.catalogRevision ||
    selection.expectedRuntimeId !== catalog.runtimeId ||
    selection.expectedAdapterGeneration !== catalog.adapterGeneration
  ) {
    return false;
  }
  const descriptor = catalog.models?.find(
    (model) => model.id === selection.modelId,
  );
  return Boolean(
    descriptor && optionsMatchDescriptor(selection.options ?? {}, descriptor),
  );
}

function selectionsEqual(
  left: FrozenSessionModelSelection,
  right: FrozenSessionModelSelection,
): boolean {
  return (
    left.catalogRevision === right.catalogRevision &&
    left.modelId === right.modelId &&
    left.expectedSessionId === right.expectedSessionId &&
    left.expectedRuntimeId === right.expectedRuntimeId &&
    left.expectedAdapterGeneration === right.expectedAdapterGeneration &&
    optionsEqual(left.options ?? {}, right.options ?? {})
  );
}

function optionsEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftEntries = Object.entries(left).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const rightEntries = Object.entries(right).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries);
}

function catalogGenerationKey(catalog: SessionModelCatalog): string {
  return JSON.stringify([
    catalog.catalogRevision,
    catalog.runtimeId,
    catalog.adapterGeneration,
  ]);
}

function validBinding(binding: SessionModelBinding): boolean {
  return (
    validId(binding.gateway) &&
    validId(binding.agentId) &&
    validId(binding.sessionId)
  );
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    byteLength(value) <= MAX_MODEL_ID_BYTES
  );
}

function validCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null
    ? (value as Record<string, unknown>)
    : null;
}

function optionalStringFields(
  value: Record<string, unknown>,
  fields: readonly string[],
): Record<string, string> | null {
  const result: Record<string, string> = {};
  for (const field of fields) {
    if (!(field in value)) continue;
    const candidate = value[field];
    if (!validId(candidate)) return null;
    result[field] = candidate;
  }
  return result;
}

function bindingKey(binding: SessionModelBinding): string {
  const node = binding.node?.trim().toLowerCase();
  return node
    ? JSON.stringify([binding.gateway, binding.agentId, binding.sessionId, node])
    : JSON.stringify([binding.gateway, binding.agentId, binding.sessionId]);
}

function pendingKey(
  binding: SessionModelBinding,
  clientMessageId: string,
  callerScope: string,
): string {
  return `${bindingKey(binding)}\u0000${callerScope}\u0000${clientMessageId}`;
}

const INVALID_JSON = Symbol("invalid-json");

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    deepFreeze(nested);
  }
  return value;
}

function switchObservations(catalog: AcpModelCatalog): import("./acpModelCatalog").NativeSwitchFact[] {
  const { wait: _wait, ...observations } = catalog.switchFacts;
  return Object.values(observations);
}

// Native facts, never the RPC acknowledgement, settle an outstanding choice.
function reconcileNativeSwitch(request: NativeModelSwitchRequest | undefined, catalog: AcpModelCatalog): { nativeSwitch?: NativeModelSwitchRequest } {
  if (!request || request.runtimeId !== catalog.runtimeId) return {};
  const expectedOwner = request.offerBindingId ?? request.nativeBindingId;
  if (expectedOwner && catalog.nativeBindingId && expectedOwner !== catalog.nativeBindingId) return {};
  let pending: NativeModelSwitchRequest = { ...request, wait: undefined };
  if (nativeSwitchSettled(pending.status)) return { nativeSwitch: pending };
  const matchesModel = (fact: import("./acpModelCatalog").NativeSwitchFact) =>
    (fact.requestedModelId ?? fact.modelId) === pending.modelId;
  const matches = (fact: import("./acpModelCatalog").NativeSwitchFact) =>
    matchesModel(fact) && (pending.effort === undefined || fact.effort === pending.effort);
  const fresh = (fact: import("./acpModelCatalog").NativeSwitchFact) =>
    fact.observedAt > pending.observedAfter || (fact.requestId !== undefined && fact.requestId > pending.afterNativeRequestId);
  // Only this mutation's own RPC result can bind a native request id. Shared
  // latest-request facts may belong to a different client choosing the same ID.
  const owned = (fact: import("./acpModelCatalog").NativeSwitchFact) => pending.nativeRequestId !== undefined
    && fact.requestId === pending.nativeRequestId && fact.bindingId === pending.nativeBindingId;
  const confirmed = catalog.switchFacts.confirmed;
  if (confirmed && matches(confirmed) && owned(confirmed)) return {};
  const sent = catalog.switchFacts.sent;
  // The model step can be sent before the requested effort is staged.
  if (sent && owned(sent) && matchesModel(sent) && (sent.effort === undefined || matches(sent))) {
    pending = { ...pending, nativeSendObserved: true };
  }
  const notSent = [catalog.switchFacts.notSent, catalog.switchFacts.rejected].some(
    fact => fact?.failure === "not-sent" && matches(fact) && fresh(fact) && owned(fact),
  );
  if (notSent) {
    // A model-plus-effort request can have sent its model before the effort
    // couldn't stage. In that case we cannot claim the whole request was unsent.
    return { nativeSwitch: { ...pending, status: pending.nativeSendObserved ? "unknown" : "not-sent" } };
  }
  const rejected = catalog.switchFacts.rejected;
  if (rejected && matches(rejected) && fresh(rejected) && owned(rejected)) {
    return { nativeSwitch: {
      ...pending, status: rejected.failure === "native-refusal" ? "rejected" : "unknown",
      ...(rejected.modelNotFound && { failureReason: "model_not_found" as const }),
    } };
  }
  const unconfirmed = catalog.switchFacts.unconfirmed;
  if (unconfirmed && matches(unconfirmed) && fresh(unconfirmed) && owned(unconfirmed)) {
    return { nativeSwitch: { ...pending, status: "unknown" } };
  }
  // Shared ACP configured state is display evidence. Only the setter's own
  // native configOptions response can settle this caller's operation.
  const requested = catalog.switchFacts.requested;
  const wait = catalog.switchFacts.wait;
  if (requested && matches(requested) && owned(requested) && wait) {
    return { nativeSwitch: { ...pending, wait } };
  }
  return { nativeSwitch: pending };
}
