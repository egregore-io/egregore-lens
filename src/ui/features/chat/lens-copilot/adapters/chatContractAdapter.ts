import type { ChatStreamRow, ToolCallChip } from "@/lib/types";
import type { ChatContract } from "@/ui/workbench/contracts";
import type { ChatInput, ChatRewindSnapshotMeta } from "@/ports";
import { nearestSnapshotForMessage } from "@/ui/features/chat/history/turnBuilder";
import { requestPaneActivation } from "@/ui/workbench/routing";

export type LensSuggestion = {
  id: string;
  title: string;
  text: string;
};

export type LensChatViewModel = {
  activeProvider?: string | null;
  bootError: string | null;
  /** False: a sent message has nothing here to edit it with, so there is no pencil. */
  offersHistory?: boolean;
  canBranch?: boolean;
  branchDisabledReason?: string;
  canRewind: boolean;
  rewindDisabledReason?: string;
  chatId: string;
  draft: string;
  inFlight: boolean;
  messages: ChatContract["core"]["transcript"]["messages"];
  mode?: ChatInput["mode"];
  placeholder?: string;
  /** Surface-specific composer affordances (contract addOns.custom). */
  customAddOns?: ChatContract["addOns"]["custom"];
  ready: boolean;
  readonly: boolean;
  rows: ChatStreamRow[];
  pagination?: ChatContract["core"]["transcript"]["pagination"];
  loadFullBlock?: ChatContract["core"]["transcript"]["loadFullBlock"];
  onVisibleTurnIdsChange?: ChatContract["core"]["transcript"]["onVisibleTurnIdsChange"];
  sessionId: string | null;
  suggestions: LensSuggestion[];
  surfaceId?: string;
  toolCalls: ToolCallChip[];
  branchFromMessage(messageOrdinal: number, messageId: string): Promise<void>;
  editMessage(messageOrdinal: number, messageId: string, content: string): Promise<void>;
  inspectAuxiliary(sessionId: string): Promise<void>;
  listRewindSnapshots(): Promise<ChatRewindSnapshotMeta[]>;
  submit(input: ChatInput): Promise<void> | void;
  submitText(
    text: string,
    attachments?: ChatInput["attachments"],
  ): Promise<void> | void;
  undoFromMessage(messageOrdinal: number): Promise<void>;
  stop(): Promise<void> | void;
};

export function chatContractToViewModel(
  contract: ChatContract,
  options: {
    surfaceId?: string;
    suggestions?: LensSuggestion[];
    composerInstanceId?: string;
  } = {},
): LensChatViewModel {
  const tools =
    contract.addOns.tools.available
      ? contract.addOns.tools.toolCalls
      : contract.core.transcript.toolCalls;
  const history = contract.addOns.history;
  const activeProvider = contract.addOns.profile.available
    ? contract.addOns.profile.activeModel?.provider ??
      contract.addOns.profile.activeProfile?.bundle.provider ??
      null
    : null;
  return {
    activeProvider,
    bootError: contract.core.lifecycle.bootError,
    offersHistory: history.available,
    canBranch: history.available && (history.canBranch ?? true),
    branchDisabledReason: history.available ? history.branchDisabledReason : history.reason,
    canRewind: history.available && (history.canRewind ?? true),
    rewindDisabledReason: history.available ? history.rewindDisabledReason : history.reason,
    chatId: contract.core.identity.chatId,
    draft: contract.core.composer.draft ?? "",
    inFlight: contract.core.lifecycle.inFlight,
    messages: contract.core.transcript.messages,
    mode: contract.core.composer.mode,
    placeholder: contract.core.composer.placeholder,
    customAddOns: contract.addOns.custom,
    ready: contract.core.lifecycle.ready,
    readonly: contract.core.composer.readonly,
    rows: contract.core.transcript.rows,
    pagination: contract.core.transcript.pagination,
    loadFullBlock: contract.core.transcript.loadFullBlock,
    onVisibleTurnIdsChange: contract.core.transcript.onVisibleTurnIdsChange,
    sessionId: contract.core.identity.sessionId ?? null,
    suggestions: options.suggestions ?? [],
    surfaceId: options.surfaceId ?? contract.core.identity.surfaceId,
    toolCalls: tools,
    branchFromMessage: async (messageOrdinal, messageId) => {
      if (history.available) {
        await history.branchFromMessage(messageOrdinal, {
          messageId,
          mode: "at",
          ...(options.composerInstanceId
            ? { composerInstanceId: options.composerInstanceId }
            : {}),
        });
      }
    },
    editMessage: async (messageOrdinal, messageId, content) => {
      if (history.available) {
        if (options.composerInstanceId) {
          await history.editMessage(messageOrdinal, messageId, content, {
            composerInstanceId: options.composerInstanceId,
          });
        } else {
          await history.editMessage(messageOrdinal, messageId, content);
        }
      }
    },
    inspectAuxiliary: async () => {
      // Open the auxiliary lane on the right.
      requestPaneActivation("aux_lane", { slot: "right" });
    },
    listRewindSnapshots: async () => {
      if (!history.available) return [];
      return history.listRewindSnapshots();
    },
    submit: contract.core.composer.submit,
    submitText: (text, attachments) =>
      contract.core.composer.submit({
        text,
        mode: contract.core.composer.mode,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      }),
    undoFromMessage: async (messageOrdinal) => {
      if (history.available) {
        const target = nearestSnapshotForMessage(
          await history.listRewindSnapshots(),
          messageOrdinal,
        );
        if (target == null) {
          throw new Error("No rewind target is available for this turn yet.");
        }
        await history.rewindTo(target, {
          context_only: true,
          reason: `Lens undo branch from message ${messageOrdinal}`,
        });
      }
    },
    stop: async () => {
      await contract.core.composer.stop?.();
    },
  };
}
