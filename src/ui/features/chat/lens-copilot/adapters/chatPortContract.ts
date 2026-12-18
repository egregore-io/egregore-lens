import type { ChatPort } from "@/ports";
import type { ChatContract } from "@/ui/workbench/contracts";
import {
  buildChatContract,
  unavailableCapability,
} from "@/ui/workbench/contracts";

export function chatPortToContract(
  chat: ChatPort,
  options: {
    chatId: string;
    scope: ChatContract["core"]["identity"]["scope"];
    surfaceId?: string;
    chatBinding?: ChatContract["core"]["identity"]["chatBinding"];
    localSessionFolder?: string;
    retryLocalSessionFolder?(): void;
    /** T-969: the pane's own Brief and project actions for this session. */
    ownership?: Pick<
      ChatContract["core"]["composer"],
      "inspectBrief" | "inspectBriefUnavailableReason" | "projectScope"
    >;
  },
): ChatContract {
  return buildChatContract({
    core: {
      identity: {
        chatId: options.chatId,
        scope: options.scope,
        ...(options.chatBinding !== undefined
          ? { chatBinding: options.chatBinding }
          : {}),
        sessionId: chat.sessionId,
        ...(chat.sessionId ? {
          operatorSession: {
            kind: "native",
            sessionId: chat.sessionId,
            ...(options.localSessionFolder ? { localSessionFolder: options.localSessionFolder } : {}),
            ...(options.retryLocalSessionFolder ? { retryLocalSessionFolder: options.retryLocalSessionFolder } : {}),
          } as const,
        } : {}),
        surfaceId: options.surfaceId,
        ...(chat.sessionId && chat.activeSessionMeta?.id === chat.sessionId
          ? { projectId: chat.activeSessionMeta.project_id ?? null }
          : {}),
      },
      transcript: {
        hydrationStatus: chat.chatHydrationStatus,
        projectionMode: chat.chatProjectionMode,
        viewport: chat.chatViewport,
        messages: chat.messages,
        rows: chat.rows,
        toolCalls: chat.toolCalls,
        snapshot: chat.snapshot,
        rememberViewport: chat.rememberViewport,
        ...(chat.pagination ? { pagination: chat.pagination } : {}),
      },
      composer: {
        mode: chat.apiMode,
        readonly: false,
        disabledReason: null,
        submit: chat.sendMessage,
        ...(chat.steerMessage ? { steer: chat.steerMessage } : {}),
        sendQueued: chat.sendQueuedMessages,
        stop: chat.stop,
        ...(options.ownership ?? {}),
      },
      lifecycle: {
        status: chat.status,
        ready: chat.ready,
        inFlight: chat.inFlight,
        bootError: chat.bootError,
        activeSessionMeta: chat.activeSessionMeta,
        continue: chat.continueSession,
        newChat: chat.newChat,
        refresh: chat.refreshContext,
        selectSession: chat.selectSession,
      },
    },
    addOns: {
      attachments: {
        available: true,
        kinds: ["image", "file"],
      },
      auxiliaries: {
        available: true,
        overseerStatus: chat.overseerStatus,
      },
      context: {
        available: true,
        snapshot: chat.snapshot,
        refreshContext: chat.refreshContext,
      },
      controlRequests: unavailableCapability(
        "control requests are rendered by ControlRequestsHost and composer aux bar",
      ),
      custom: [],
      history: {
        available: true,
        branchFromMessage: chat.branchFromMessage,
        editMessage: chat.editMessage,
        listRewindSnapshots: chat.listRewindSnapshots,
        rewindTo: chat.rewindTo,
      },
      profile: {
        available: true,
        activeModel: chat.activeModel,
        activeProfile: chat.activeProfile,
        apiMode: chat.apiMode,
        refreshProfiles: chat.refreshProfiles,
        setApiMode: chat.setApiMode,
        setModel: chat.setModel,
        switchProfile: chat.switchProfile,
      },
      queue: {
        available: true,
        authority: "client",
        pendingMessages: chat.pendingMessages,
        removeQueuedMessage: chat.removeQueuedMessage,
        retryQueuedMessage: chat.retryQueuedMessage,
        sendQueuedMessages: chat.sendQueuedMessages,
      },
      reasoning: {
        available: true,
        reasoningEffort: chat.activeModel?.reasoningEffort ?? "auto",
      },
      scaffolds: {
        available: true,
        invokeScaffold: chat.invokeScaffold,
      },
      tools: {
        available: true,
        toolCalls: chat.toolCalls,
      },
      voice: unavailableCapability("voice input is not wired"),
    },
  });
}
