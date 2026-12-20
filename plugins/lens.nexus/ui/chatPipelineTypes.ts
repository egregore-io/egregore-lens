/**
 * Pure type-only wire protocol shared between `chatPipelineClient.ts` (main
 * thread) and `chatPipeline.worker.ts` (dedicated Web Worker) for T-1909.
 *
 * Keeping protocol types separate guarantees the main-thread client never
 * statically imports the worker implementation.
 */

import type { NexusConversationRow } from "./chatContract";

export const DEFAULT_VISIBLE_WINDOW_LIMIT = 80;

export type ChatPipelineCancelMessage = {
  type: "cancel";
  sessionKey: string;
  upToRevision: number;
};

export type ChatPipelinePrepareWriteRequest = {
  type: "cache_prepare_write";
  requestId: number;
  sessionKey: string;
  revision: number;
  existing: readonly NexusConversationRow[];
  live: readonly NexusConversationRow[];
  mode: "replace" | "append";
  limit?: number;
  maxBytes?: number;
  visibleWindowLimit?: number;
};

export type ChatPipelineHydrateReadRequest = {
  type: "cache_hydrate_read";
  requestId: number;
  sessionKey: string;
  revision: number;
  raw: unknown;
  limit?: number;
  visibleWindowLimit?: number;
};

export type ChatPipelineOrderReconcileRequest = {
  type: "order_reconcile";
  requestId: number;
  sessionKey: string;
  revision: number;
  rows: readonly NexusConversationRow[];
  visibleWindowLimit?: number;
};

export type ChatPipelineRequest =
  | ChatPipelineCancelMessage
  | ChatPipelinePrepareWriteRequest
  | ChatPipelineHydrateReadRequest
  | ChatPipelineOrderReconcileRequest;

export type ChatPipelineResultResponse =
  | {
      type: "result";
      kind: "cache_prepare_write";
      requestId: number;
      sessionKey: string;
      revision: number;
      rows: NexusConversationRow[];
      visibleRows: NexusConversationRow[];
      bytes: number;
    }
  | {
      type: "result";
      kind: "cache_hydrate_read";
      requestId: number;
      sessionKey: string;
      revision: number;
      rows: NexusConversationRow[];
      visibleRows: NexusConversationRow[];
    }
  | {
      type: "result";
      kind: "order_reconcile";
      requestId: number;
      sessionKey: string;
      revision: number;
      rows: NexusConversationRow[];
      visibleRows: NexusConversationRow[];
    };

export type ChatPipelineCancelledResponse = {
  type: "cancelled";
  requestId: number;
  sessionKey: string;
  revision: number;
};

export type ChatPipelineErrorResponse = {
  type: "error";
  requestId: number;
  sessionKey: string;
  revision: number;
  message: string;
};

export type ChatPipelineResponse =
  | ChatPipelineResultResponse
  | ChatPipelineCancelledResponse
  | ChatPipelineErrorResponse;
