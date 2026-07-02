import type { ChatStreamRow, ToolCallChip } from "@/lib/types";
import type { ChatContract } from "@/ui/workbench/contracts";
import type { ChatInput, ChatRewindSnapshotMeta, ReadonlyBranchView } from "@/ports";
import { nearestSnapshotForMessage } from "@/ui/features/chat/history/turnBuilder";
import { requestPaneActivation } from "@/ui/workbench/routing";

export type LensSuggestion = {
  id: string;
  title: string;
  text: string;
};

export type LensChatViewModel = {
  bootError: string | null;
  canRewind: boolean;
  chatId: string;
  draft: string;
  inFlight: boolean;
  messages: ChatContract["core"]["transcript"]["messages"];
  ready: boolean;
  readonly: boolean;
  readonlyBranchView: ReadonlyBranchView | null;
  rows: ChatStreamRow[];
  sessionId: string | null;
  suggestions: LensSuggestion[];
  surfaceId?: string;
  toolCalls: ToolCallChip[];
  branchFromMessage(messageOrdinal: number, messageId: string): Promise<void>;
  editMessage(messageOrdinal: number, messageId: string, content: string): Promise<void>;
  inspectAuxiliary(sessionId: string): Promise<void>;
  listRewindSnapshots(): Promise<ChatRewindSnapshotMeta[]>;
  submit(input: ChatInput): Promise<void> | void;
  submitText(text: string): Promise<void> | void;
  undoFromMessage(messageOrdinal: number): Promise<void>;
  stop(): Promise<void> | void;
};

export function chatContractToViewModel(
  contract: ChatContract,
  options: { surfaceId?: string; suggestions?: LensSuggestion[] } = {},
): LensChatViewModel {
  const tools =
    contract.addOns.tools.available
      ? contract.addOns.tools.toolCalls
      : contract.core.transcript.toolCalls;
  const history = contract.addOns.history;
  return {
    bootError: contract.core.lifecycle.bootError,
    canRewind: history.available,
    chatId: contract.core.identity.chatId,
    draft: contract.core.composer.draft ?? "",
    inFlight: contract.core.lifecycle.inFlight,
    messages: contract.core.transcript.messages,
    ready: contract.core.lifecycle.ready,
    readonly: contract.core.composer.readonly,
    readonlyBranchView: contract.addOns.auxiliaries.available
      ? contract.addOns.auxiliaries.readonlyBranchView
      : null,
    rows: contract.core.transcript.rows,
    sessionId: contract.core.identity.sessionId ?? null,
    suggestions: options.suggestions ?? [],
    surfaceId: options.surfaceId ?? contract.core.identity.surfaceId,
    toolCalls: tools,
    branchFromMessage: async (messageOrdinal, messageId) => {
      if (history.available) {
        await history.branchFromMessage(messageOrdinal, { messageId, mode: "at" });
      }
    },
    editMessage: async (messageOrdinal, messageId, content) => {
      if (history.available) {
        await history.editMessage(messageOrdinal, messageId, content);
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
    submitText: (text) => contract.core.composer.submit({ text, mode: contract.core.composer.mode }),
    undoFromMessage: async (messageOrdinal) => {
      if (history.available) {
        const target = nearestSnapshotForMessage(
          await history.listRewindSnapshots(),
          messageOrdinal,
        );
        if (target == null) {
          throw new Error("No rewind snapshot is available for this turn yet.");
        }
        await history.rewindTo(target, {
          context_only: true,
          reason: `Lens undo branch from message ${messageOrdinal}`,
        });
      }
    },
    stop: () => contract.core.composer.stop?.(),
  };
}
