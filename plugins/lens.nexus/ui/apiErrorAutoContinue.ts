import type { NexusStreamRow } from "./sessionStreamStore";
import { emitChatStreamLog } from "./chatStreamLog";

export const AUTO_CONTINUE_PROMPT = "Continue where you left off.";
export const AUTO_CONTINUE_MAX_RETRIES = 3;
export const AUTO_CONTINUE_BACKOFF_MS: readonly number[] = [3_000, 6_000, 12_000];
export const AUTO_CONTINUE_CLIENT_ID_PREFIX = "auto-continue:";

const API_ERROR_TEXT_PREFIX_RE = /^API Error:\s*/i;
const NON_RETRYABLE_ERROR_RE =
  /\b(401|403|unauthorized|forbidden|invalid_api_key|invalid api key|authentication|model_not_found|billing|insufficient_quota|credit balance|context_length_exceeded|prompt is too long)\b/i;

export type AutoContinueNotice = Readonly<{
  id: string;
  when: number;
  text: string;
}>;

export type DetectedApiTurnError = Readonly<{
  reason: string;
  fingerprint: string;
}>;

export type TurnEndedObservation<TAuthority = unknown> = Readonly<{
  laneKey: string;
  target: string;
  authority?: TAuthority;
  rows: readonly NexusStreamRow[];
  turnFailed?: boolean;
  turnError?: string | null;
}>;

export type AutoContinueDispatch<TAuthority = unknown> = Readonly<{
  laneKey: string;
  target: string;
  authority?: TAuthority;
  attempt: number;
  prompt: string;
  clientMessageId: string;
}>;

export type ApiErrorAutoContinueOptions<TAuthority = unknown> = Readonly<{
  maxRetries?: number;
  backoffMs?: readonly number[];
  isEnabledForLane?: (laneKey: string, target: string) => boolean;
  isLaneTurnActive: (laneKey: string) => boolean;
  isGatewayConnected: () => boolean;
  dispatchContinue: (dispatch: AutoContinueDispatch<TAuthority>) => Promise<void> | void;
  onNoticeChange?: (laneKey: string) => void;
  now?: () => number;
}>;

export function isAutoContinueClientMessageId(
  clientMessageId: string | null | undefined,
): boolean {
  return (
    typeof clientMessageId === "string" &&
    clientMessageId.startsWith(AUTO_CONTINUE_CLIENT_ID_PREFIX)
  );
}

export function makeAutoContinueClientMessageId(
  target: string,
  attempt: number,
  nowMs = Date.now(),
): string {
  const safeTarget = target.replace(/[^A-Za-z0-9._-]/g, "_") || "agent";
  return `${AUTO_CONTINUE_CLIENT_ID_PREFIX}${safeTarget}:${attempt}:${nowMs}`;
}

export function isNonRetryableTurnError(text: string | null | undefined): boolean {
  if (!text) return false;
  return NON_RETRYABLE_ERROR_RE.test(text);
}

function rowHasExplicitApiErrorFlag(row: NexusStreamRow): boolean {
  if (row.isApiErrorMessage === true) return true;
  const entry = row.evidence?.entry as Record<string, unknown> | undefined;
  if (!entry || typeof entry !== "object") return false;
  const record = entry.record as Record<string, unknown> | undefined;
  const payload = record?.payload as Record<string, unknown> | undefined;
  const event = (payload?.event ?? entry.hook) as Record<string, unknown> | undefined;
  const doc = event?.document as Record<string, unknown> | undefined;
  const docData = doc?.data as Record<string, unknown> | undefined;
  const candidates = [entry, record, payload, event, doc, docData];
  for (const obj of candidates) {
    if (!obj || typeof obj !== "object") continue;
    if (
      obj.isApiErrorMessage === true ||
      obj.is_api_error_message === true ||
      obj.isAbortedMidStream === true
    ) {
      return true;
    }
    if (
      obj.hook_event_name === "StopFailure" ||
      obj.kind === "StopFailure"
    ) {
      return true;
    }
  }
  return false;
}

function isAssistantRow(row: NexusStreamRow): boolean {
  return row.role === "agent" || row.role === "assistant";
}

function isOperatorRow(row: NexusStreamRow): boolean {
  return row.role === "operator" || row.role === "user";
}

/**
 * Inspect the rows of the turn that just ended plus any authoritative RUN_ERROR
 * metadata to determine whether the turn died on a retryable API/transport error.
 */
export function detectTurnApiOrTransportError(input: {
  rows: readonly NexusStreamRow[];
  turnFailed?: boolean;
  turnError?: string | null;
  turnEpoch: number;
}): DetectedApiTurnError | null {
  const { rows, turnFailed = false, turnError = null, turnEpoch } = input;
  const trimmedTurnError = typeof turnError === "string" ? turnError.trim() : "";
  if (isNonRetryableTurnError(trimmedTurnError)) {
    return null;
  }

  let lastUserIdx = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (isOperatorRow(rows[i]!)) {
      lastUserIdx = i;
      break;
    }
  }
  const turnRows = lastUserIdx >= 0 ? rows.slice(lastUserIdx + 1) : rows;
  let lastAssistant: NexusStreamRow | null = null;
  for (let i = turnRows.length - 1; i >= 0; i -= 1) {
    const row = turnRows[i]!;
    if (isAssistantRow(row) && !row.tool && row.channel !== "reasoning" && row.channel !== "compaction") {
      lastAssistant = row;
      break;
    }
  }

  const assistantText = (lastAssistant?.text ?? "").trim();
  const explicitFlag = lastAssistant ? rowHasExplicitApiErrorFlag(lastAssistant) : false;
  const completedNormally = lastAssistant?.turnEnded === true;

  if (explicitFlag) {
    if (isNonRetryableTurnError(assistantText)) {
      return null;
    }
    const reason = (assistantText || trimmedTurnError || "API or transport error").slice(0, 180);
    const rowKey = lastAssistant?.occurrenceId ?? lastAssistant?.id ?? "";
    const fingerprint = `${turnEpoch}|${rowKey}|${lastAssistant?.when ?? 0}|${reason.slice(0, 120)}`;
    return { reason, fingerprint };
  }

  // Never trigger on text in a normally completed reply (RUN_FINISHED / turnEnded).
  if (completedNormally) {
    return null;
  }

  const apiErrorText = assistantText.length > 0 && API_ERROR_TEXT_PREFIX_RE.test(assistantText);
  if (apiErrorText) {
    if (isNonRetryableTurnError(assistantText)) {
      return null;
    }
    const reason = (assistantText || trimmedTurnError || "API or transport error").slice(0, 180);
    const rowKey = lastAssistant?.occurrenceId ?? lastAssistant?.id ?? "";
    const fingerprint = `${turnEpoch}|${rowKey}|${lastAssistant?.when ?? 0}|${reason.slice(0, 120)}`;
    return { reason, fingerprint };
  }

  if (turnFailed) {
    if (isNonRetryableTurnError(assistantText)) {
      return null;
    }
    const reason = (trimmedTurnError || "Turn failed before completion").slice(0, 180);
    const rowKey = lastAssistant?.occurrenceId ?? lastAssistant?.id ?? "";
    const fingerprint = `${turnEpoch}|failed|${rowKey}|${lastAssistant?.when ?? 0}|${reason.slice(0, 120)}`;
    return { reason, fingerprint };
  }

  return null;
}

type LaneState = {
  turnEpoch: number;
  operatorStopped: boolean;
  retryCount: number;
  lastHandledFingerprint: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  exhaustedNotice: AutoContinueNotice | null;
};

export class ApiErrorAutoContinueController<TAuthority = unknown> {
  private readonly maxRetries: number;
  private readonly backoffMs: readonly number[];
  private readonly isEnabledForLane: (laneKey: string, target: string) => boolean;
  private readonly isLaneTurnActive: (laneKey: string) => boolean;
  private readonly isGatewayConnected: () => boolean;
  private readonly dispatchContinue: (dispatch: AutoContinueDispatch<TAuthority>) => Promise<void> | void;
  private readonly onNoticeChange?: (laneKey: string) => void;
  private readonly now: () => number;
  private readonly lanes = new Map<string, LaneState>();
  private disposed = false;

  constructor(options: ApiErrorAutoContinueOptions<TAuthority>) {
    this.maxRetries = Math.max(0, options.maxRetries ?? AUTO_CONTINUE_MAX_RETRIES);
    this.backoffMs =
      options.backoffMs && options.backoffMs.length > 0
        ? options.backoffMs
        : AUTO_CONTINUE_BACKOFF_MS;
    this.isEnabledForLane = options.isEnabledForLane ?? (() => true);
    this.isLaneTurnActive = options.isLaneTurnActive;
    this.isGatewayConnected = options.isGatewayConnected;
    this.dispatchContinue = options.dispatchContinue;
    this.onNoticeChange = options.onNoticeChange;
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreateLane(laneKey: string): LaneState {
    let state = this.lanes.get(laneKey);
    if (!state) {
      state = {
        turnEpoch: 0,
        operatorStopped: false,
        retryCount: 0,
        lastHandledFingerprint: null,
        timer: null,
        exhaustedNotice: null,
      };
      this.lanes.set(laneKey, state);
    }
    return state;
  }

  private clearTimer(state: LaneState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  onTurnStarted(laneKey: string): void {
    if (this.disposed || !laneKey) return;
    const state = this.getOrCreateLane(laneKey);
    this.clearTimer(state);
    state.turnEpoch += 1;
  }

  markOperatorStop(laneKey: string): void {
    if (this.disposed || !laneKey) return;
    const state = this.getOrCreateLane(laneKey);
    this.clearTimer(state);
    state.operatorStopped = true;
  }

  markOperatorSend(laneKey: string): void {
    if (this.disposed || !laneKey) return;
    const state = this.getOrCreateLane(laneKey);
    this.clearTimer(state);
    state.operatorStopped = false;
    state.retryCount = 0;
    if (state.exhaustedNotice !== null) {
      state.exhaustedNotice = null;
      this.onNoticeChange?.(laneKey);
    }
  }

  onTurnEnded(obs: TurnEndedObservation<TAuthority>): void {
    if (this.disposed || !obs.laneKey) return;
    const state = this.getOrCreateLane(obs.laneKey);

    if (!this.isEnabledForLane(obs.laneKey, obs.target)) {
      this.clearTimer(state);
      return;
    }

    if (state.operatorStopped) {
      state.operatorStopped = false;
      this.clearTimer(state);
      return;
    }

    const detected = detectTurnApiOrTransportError({
      rows: obs.rows,
      turnFailed: obs.turnFailed,
      turnError: obs.turnError,
      turnEpoch: state.turnEpoch,
    });

    if (!detected) {
      // Clean turn completion resets consecutive retry tracking.
      this.clearTimer(state);
      state.retryCount = 0;
      if (state.exhaustedNotice !== null) {
        state.exhaustedNotice = null;
        this.onNoticeChange?.(obs.laneKey);
      }
      return;
    }

    if (state.lastHandledFingerprint === detected.fingerprint) {
      return;
    }

    state.lastHandledFingerprint = detected.fingerprint;

    if (state.retryCount >= this.maxRetries) {
      this.clearTimer(state);
      state.exhaustedNotice = {
        id: `auto-continue-exhausted:${obs.laneKey}:${state.turnEpoch}`,
        when: this.now(),
        text: `[auto-continue] Paused after ${this.maxRetries} failed retries — last error: ${detected.reason}`,
      };
      this.onNoticeChange?.(obs.laneKey);
      return;
    }

    const nextAttempt = state.retryCount + 1;
    const delayMs =
      this.backoffMs[Math.min(nextAttempt - 1, this.backoffMs.length - 1)] ?? 3_000;

    this.clearTimer(state);
    const scheduledEpoch = state.turnEpoch;
    const timer = setTimeout(() => {
      if (this.disposed) return;
      if (state.timer !== timer) return;
      state.timer = null;
      if (state.turnEpoch !== scheduledEpoch) return;
      if (state.operatorStopped) return;
      if (!this.isEnabledForLane(obs.laneKey, obs.target)) return;
      if (!this.isGatewayConnected()) return;
      if (this.isLaneTurnActive(obs.laneKey)) return;

      state.retryCount = nextAttempt;
      state.exhaustedNotice = {
        id: `auto-continue-retry:${obs.laneKey}:${state.turnEpoch}:${nextAttempt}`,
        when: this.now(),
        text: `[auto-continue] Turn interrupted (${detected.reason}) — sent continue (${nextAttempt}/${this.maxRetries})`,
      };
      this.onNoticeChange?.(obs.laneKey);
      const clientMessageId = makeAutoContinueClientMessageId(
        obs.target,
        nextAttempt,
        this.now(),
      );
      try {
        const result = this.dispatchContinue({
          laneKey: obs.laneKey,
          target: obs.target,
          authority: obs.authority,
          attempt: nextAttempt,
          prompt: AUTO_CONTINUE_PROMPT,
          clientMessageId,
        });
        if (result && typeof (result as Promise<void>).catch === "function") {
          void (result as Promise<void>).catch((error: unknown) => {
            // Swallow transient dispatch errors; never crash the renderer.
            emitChatStreamLog({
              event: "chat.auto_continue.dispatch_failed",
              level: "warn",
              outcome: "fail",
              agent: obs.target,
              sessionId: obs.laneKey,
              summary: `auto-continue async dispatch failed (attempt ${nextAttempt}/${this.maxRetries}): ${error instanceof Error ? error.message : String(error)}`,
              data: { attempt: nextAttempt, reason: detected.reason },
            });
          });
        }
      } catch (error) {
        // Swallow synchronous dispatch errors.
        emitChatStreamLog({
          event: "chat.auto_continue.dispatch_failed",
          level: "warn",
          outcome: "fail",
          agent: obs.target,
          sessionId: obs.laneKey,
          summary: `auto-continue sync dispatch failed (attempt ${nextAttempt}/${this.maxRetries}): ${error instanceof Error ? error.message : String(error)}`,
          data: { attempt: nextAttempt, reason: detected.reason },
        });
      }
    }, delayMs);
    state.timer = timer;
  }

  getNotice(laneKey: string): AutoContinueNotice | null {
    return this.lanes.get(laneKey)?.exhaustedNotice ?? null;
  }

  cancelLane(laneKey: string): void {
    const state = this.lanes.get(laneKey);
    if (!state) return;
    this.clearTimer(state);
  }

  cancelAll(): void {
    for (const state of this.lanes.values()) {
      this.clearTimer(state);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAll();
    this.lanes.clear();
  }
}
