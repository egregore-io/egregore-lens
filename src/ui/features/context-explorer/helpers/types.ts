import type { OverseerEvent } from "@/ports";
import type { ContextSnapshot } from "@/lib/types";

export interface WireRequestSnapshot {
  provider?: unknown;
  captured_at?: unknown;
  message_count?: unknown;
  tool_count?: unknown;
  request?: unknown;
}

export interface RequestMessageTokenStat {
  index: number;
  role: string;
  label: string;
  source: "system" | "messages" | "contents";
  chars: number;
  tokens: number;
  parts: number;
}

export interface RequestTokenSummary {
  messages: RequestMessageTokenStat[];
  totalChars: number;
  totalTokens: number;
  note: string;
  source?: string;
}

export interface CurrentTextTokenSummary {
  source: string;
  messages: number;
  totalChars: number;
  totalTokens: number;
}

export interface ScaffoldTokenStat {
  id: string;
  type: string;
  label: string;
  summary: string;
  coord: string;
  tokens: number;
  source: "rendered" | "estimated";
}

export interface ComponentProjectionStat {
  id: string;
  kind: string;
  owner: string;
  lifecycle: string;
  revision: number | null;
  stateTokens: number;
  projectionTokens: number;
  totalTokens: number;
  stateChars: number;
  projectionChars: number;
  totalChars: number;
  view: string | null;
}

export interface TokenTimelinePoint {
  index: number;
  label: string;
  turnId: string | null;
  cycle: number | null;
  provider: string | null;
  model: string | null;
  capturedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  chars: number;
  messages: number;
  estimated: boolean;
}

export interface TransactionTraceStat {
  id: string;
  phase: string;
  transactionIndex: number | null;
  turnId: string | null;
  requestId: string | null;
  createdAt: string | null;
  hasPact: boolean;
  hasProviderRequest: boolean;
  hasProviderResponse: boolean;
  eventCount: number;
  mutationCount: number;
}

export interface ContextDashboardStats {
  coreRequestCount: number;
  coreProviderCalls: number | null;
  coreOutboundCalls: number | null;
  overseerRequestCount: number;
  overseerWakeCount: number;
  overseerInterventionCount: number;
  overseerBreakpointCount: number;
  overseerErrorCount: number;
  totalTimelineTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  peakRequest: TokenTimelinePoint | null;
  requestCaptured: boolean;
  lastOverseerEvent: OverseerEvent | null;
}

export interface ComparableContextMessage {
  index: number;
  label: string;
  role: string;
  id?: string | null;
  text: string;
  chars: number;
  tokens: number;
  source: "pact" | "request";
}

export interface ContextExplorerRuntime {
  snapshot: ContextSnapshot | null;
  inFlight: boolean;
  sessionId: string | null;
  messageCount: number;
  toolCallCount: number;
  pendingCount: number;
  queuedAddCount: number;
  queuedRemovalCount: number;
  activeProfileId: string | null;
  overseerStatus?: {
    phase: string;
    label: string;
    detail: string | null;
    active: boolean;
    error: string | null;
    timestamp: number;
    durationMs: number | null;
    taskId: string | null;
    result: Record<string, unknown> | null;
  } | null;
  refreshContext: () => Promise<ContextSnapshot | null>;
}
