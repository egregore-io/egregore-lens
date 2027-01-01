import { hasRecordedOperatorOrigin } from "./injectedSystemNotice";
import { readableMessage } from "./messageThread";
import type { ChatPlaneContract } from "@/plugin/chat-plane";
import type { ChatRewindSnapshotMeta } from "@/ports";
import type { SessionHistoryCapabilities } from "./acpModelCatalog";
import type { NexusConversationRow } from "./chatContract";

export type NexusSessionHistoryAddOn = NonNullable<
  Parameters<ChatPlaneContract["buildConversation"]>[0]["addOns"]
>["history"];

export type NexusHistoryRpcResult = {
  sessionId: string;
  agentId: string;
  agentName: string;
  parentSessionId: string;
  forkKind: string;
  harness: string;
  originalPreserved?: boolean;
  inPlace?: boolean;
  nativeSessionId?: string | null;
  previousNativeSessionId?: string | null;
  warnings?: string[];
};

/**
 * Canonical per-harness history capabilities fallback when `/models` has not
 * yet delivered `historyCapabilities` from Nexus Core. Matches revision 7.
 */
export function resolveSessionHistoryCapabilities(
  catalogCaps: SessionHistoryCapabilities | undefined | null,
  harness: string | null | undefined,
  runtimeMode: "headed" | "headless" | string | null | undefined,
): SessionHistoryCapabilities {
  if (catalogCaps) return catalogCaps;
  const normalized = (harness ?? "").trim().toLowerCase();
  const headed = runtimeMode === "headed";
  switch (normalized) {
    case "claude":
    case "claude-code":
      return {
        canFork: true,
        canRewind: true,
        forkReason: null,
        rewindReason: null,
        restoresFiles: false,
        granularity: "turn",
        rewindInPlace: false,
      };
    case "codex":
      return {
        canFork: true,
        canRewind: true,
        forkReason: null,
        rewindReason: null,
        restoresFiles: false,
        granularity: "turn",
        rewindInPlace: false,
      };
    case "opencode":
      return {
        canFork: true,
        canRewind: true,
        forkReason: null,
        rewindReason: null,
        restoresFiles: false,
        granularity: "message",
        rewindInPlace: false,
      };
    case "agy":
    case "antigravity":
      return headed
        ? {
            canFork: false,
            canRewind: true,
            forkReason: "Antigravity can't branch from a message yet",
            rewindReason: null,
            restoresFiles: false,
            granularity: "turn",
            rewindInPlace: true,
          }
        : {
            canFork: false,
            canRewind: false,
            forkReason: "Antigravity can't branch from a message yet",
            rewindReason: "Antigravity headless ACP doesn't support rewind yet",
            restoresFiles: false,
            granularity: "turn",
            rewindInPlace: false,
          };
    default:
      return {
        canFork: false,
        canRewind: false,
        forkReason: "This harness doesn't support history actions yet",
        rewindReason: "This harness doesn't support history actions yet",
        restoresFiles: false,
        granularity: "turn",
        rewindInPlace: false,
      };
  }
}

const SYNTHETIC_ID_PREFIXES = [
  "nexus-occurrence:v1:",
  "legacy:",
  "legacy-block:",
  "pending:",
  "optimistic:",
  "acp_msg_",
  "acp_thought_",
  "tool:",
  "rows:",
];

function verifiedNativeMessageId(candidate: string | null | undefined): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  if (SYNTHETIC_ID_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return undefined;
  }
  return trimmed;
}

function verifiedNativeTurnId(candidate: string | null | undefined): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.startsWith("rows:") || trimmed.startsWith("legacy:")) {
    return undefined;
  }
  return trimmed;
}

function promptSnippet(body: string | null | undefined): string | undefined {
  if (typeof body !== "string") return undefined;
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  return firstLine.slice(0, 80);
}

/** Branching from a message, taking a turn back and editing a sent message are switched off in the chat until Lens
 * fully supports them: drawn, but disabled. `true` brings all three back; what an agent can do is then up to Nexus. */
export const HISTORY_ACTIONS_OFFERED: boolean = false;
const NOT_YET = "Coming in a later version";

export function buildNexusSessionHistoryAddOn(options: {
  offered?: boolean;
  capabilities: SessionHistoryCapabilities;
  rows: readonly NexusConversationRow[];
  invokeFork: (params: {
    messageId?: string;
    messageOrdinal: number;
    nativeMessageId?: string;
    nativeTurnId?: string;
    mode?: "before" | "at";
  }) => Promise<NexusHistoryRpcResult>;
  invokeRewind: (params: {
    messageId?: string;
    messageOrdinal?: number;
    nativeMessageId?: string;
    nativeTurnId?: string;
    targetPromptText?: string;
    stepsFromNewest?: number;
    contextOnly: boolean;
    reason?: string;
  }) => Promise<NexusHistoryRpcResult>;
}): NexusSessionHistoryAddOn {
  const { offered = HISTORY_ACTIONS_OFFERED, rows, invokeFork, invokeRewind } = options;
  const capabilities = offered ? options.capabilities
    : { ...options.capabilities, canFork: false, canRewind: false, forkReason: NOT_YET, rewindReason: NOT_YET };
  if (offered && !capabilities.canFork && !capabilities.canRewind) {
    return {
      available: false,
      reason:
        capabilities.forkReason ??
        capabilities.rewindReason ??
        "This harness doesn't support history actions yet",
    };
  }

  const messageRows = rows.filter(
    (row) => !row.tool && !row.evidence && row.channel !== "reasoning",
  );

  const rowId = (row: NexusConversationRow): string =>
    (row.messageId && row.messageId.trim()) ||
    (row.nativeMessageId && row.nativeMessageId.trim()) ||
    row.key;

  const resolveRow = (
    ordinal: number | undefined,
    explicitId?: string,
  ): { row?: NexusConversationRow; index?: number } => {
    if (explicitId) {
      const idx = messageRows.findIndex(
        (row) =>
          rowId(row) === explicitId ||
          row.nativeMessageId?.trim() === explicitId ||
          row.key === explicitId,
      );
      if (idx >= 0) return { row: messageRows[idx], index: idx };
    }
    if (ordinal !== undefined && ordinal >= 0 && ordinal < messageRows.length) {
      return { row: messageRows[ordinal], index: ordinal };
    }
    return {};
  };

  const resolveNativeIds = (
    row: NexusConversationRow | undefined,
    explicitId?: string,
  ): { nativeMessageId?: string; nativeTurnId?: string } => {
    const nativeMessageId =
      verifiedNativeMessageId(row?.nativeMessageId) ??
      verifiedNativeMessageId(row?.messageId) ??
      verifiedNativeMessageId(explicitId);
    const nativeTurnId = verifiedNativeTurnId(row?.nativeTurnId);
    return {
      ...(nativeMessageId ? { nativeMessageId } : {}),
      ...(nativeTurnId ? { nativeTurnId } : {}),
    };
  };

  const resolveRewindPromptMeta = (
    targetIndex: number | undefined,
  ): { targetPromptText?: string; stepsFromNewest?: number } => {
    if (targetIndex === undefined || targetIndex < 0 || targetIndex >= messageRows.length) {
      return {};
    }
    // Find the target user row (or nearest preceding user row if rewinding from an assistant reply).
    let userIdx = -1;
    for (let i = targetIndex; i >= 0; i -= 1) {
      if (messageRows[i]?.mine) {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return {};
    const prompt = messageRows[userIdx]!;
    const targetPromptText = promptSnippet(readableMessage(prompt.body, hasRecordedOperatorOrigin(prompt)));
    let stepsFromNewest = 0;
    for (let i = userIdx + 1; i < messageRows.length; i += 1) {
      if (messageRows[i]?.mine) stepsFromNewest += 1;
    }
    return {
      ...(targetPromptText ? { targetPromptText } : {}),
      stepsFromNewest,
    };
  };

  return {
    available: true,
    canBranch: capabilities.canFork,
    ...(capabilities.forkReason
      ? { branchDisabledReason: capabilities.forkReason }
      : {}),
    canRewind: capabilities.canRewind,
    ...(capabilities.rewindReason
      ? { rewindDisabledReason: capabilities.rewindReason }
      : {}),
    listRewindSnapshots: async (): Promise<ChatRewindSnapshotMeta[]> => {
      if (!capabilities.canRewind) return [];
      return messageRows.map((row, index) => {
        const id = rowId(row);
        return {
          index,
          id,
          message_cycle: index,
          trigger: "turn",
          turn_id: verifiedNativeTurnId(row.nativeTurnId) ?? id,
        };
      });
    },
    branchFromMessage: async (messageOrdinal, branchOptions) => {
      if (!capabilities.canFork) {
        throw new Error(
          capabilities.forkReason ?? "Branching is not supported for this harness.",
        );
      }
      const { row } = resolveRow(messageOrdinal, branchOptions?.messageId);
      const messageId = branchOptions?.messageId ?? (row ? rowId(row) : undefined);
      const nativeIds = resolveNativeIds(row, branchOptions?.messageId);
      await invokeFork({
        ...(messageId ? { messageId } : {}),
        messageOrdinal,
        ...nativeIds,
        ...(branchOptions?.mode ? { mode: branchOptions.mode } : {}),
      });
    },
    editMessage: async (messageOrdinal, messageId) => {
      if (!capabilities.canFork) {
        throw new Error(
          capabilities.forkReason ?? "Branching is not supported for this harness.",
        );
      }
      const { row } = resolveRow(messageOrdinal, messageId);
      const resolvedId = messageId || (row ? rowId(row) : undefined);
      const nativeIds = resolveNativeIds(row, messageId);
      await invokeFork({
        ...(resolvedId ? { messageId: resolvedId } : {}),
        messageOrdinal,
        ...nativeIds,
        mode: "before",
      });
    },
    rewindTo: async (target, rewindOptions) => {
      if (!capabilities.canRewind) {
        throw new Error(
          capabilities.rewindReason ?? "Rewind is not supported for this harness.",
        );
      }
      let messageId: string | undefined;
      let messageOrdinal: number | undefined;
      let resolvedRow: NexusConversationRow | undefined;
      if (typeof target === "number") {
        const found = resolveRow(target);
        messageOrdinal = target;
        resolvedRow = found.row;
        messageId = resolvedRow ? rowId(resolvedRow) : undefined;
      } else {
        messageId = target;
        const found = resolveRow(undefined, target);
        resolvedRow = found.row;
        messageOrdinal = found.index;
      }
      const nativeIds = resolveNativeIds(resolvedRow, messageId);
      const promptMeta = resolveRewindPromptMeta(messageOrdinal);
      await invokeRewind({
        ...(messageId ? { messageId } : {}),
        ...(messageOrdinal !== undefined ? { messageOrdinal } : {}),
        ...nativeIds,
        ...promptMeta,
        contextOnly:
          rewindOptions?.context_only === undefined
            ? true
            : Boolean(rewindOptions.context_only),
        ...(rewindOptions?.reason ? { reason: rewindOptions.reason } : {}),
      });
    },
  };
}
