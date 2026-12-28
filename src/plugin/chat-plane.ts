import { bindSendTrace } from "@/lib/lensSendTrace";
import type {
  ChatAddOnsContract,
  ChatContract,
  ChatControlRequestsAddOnCapability,
  ChatCustomAddOnContract,
  ChatIdentityContract,
  ChatProfileAddOnCapability,
  ChatQueueAddOnCapability,
} from "@/ui/workbench/contracts";
import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "@/ui/workbench/contracts";
export type {
  ChatControlRequestsAddOnCapability,
  ChatQueueAddOnCapability,
} from "@/ui/workbench/contracts";
import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import type { ChatInput, ChatSessionStatus } from "@/ports/chat/ChatPort";
import {
  registerChatPaneBindingResolver,
  registerOwnedChatPaneBindingResolver,
} from "@/ui/workbench/protocol";
import type {
  ChatPaneBindingResolver,
  ChatPaneBindingResolverLifetime,
} from "@/ui/workbench/protocol";

export type ChatPlaneMessage = ChatMessage;
export type ChatPlaneStreamRow = ChatStreamRow;
export type ChatPlaneCustomAddOn = ChatCustomAddOnContract;
export type {
  ChatPaneBinding,
  ChatPaneBindingResolver,
  ResolvedChatPaneBinding,
} from "@/ui/workbench/protocol";

export type ChatPlaneBuildConversationInput = {
  identity: ChatIdentityContract;
  transcript: {
    messages: ChatPlaneMessage[];
    rows: ChatPlaneStreamRow[];
    pagination?: {
      hasBefore: boolean;
      hasAfter?: boolean;
      canAutoFillBefore?: boolean;
      /** Goes to the newest messages, however often the way is cut off. The result gives that up. */
      returnToLatest?(byHand?: boolean): (() => void) | void;
      /** This view's reader is further up, until the result is called. All views of a chat share its rows. */
      readFurtherUp?(): () => void;
      /** Another view's reader is further up: the newest messages come only when this one's reader asks. */
      heldByReader?: boolean;
      /** So many new messages wait for the way back to the end, and are not among the rows. */
      waitingMessages?: number;
      loadingBefore: boolean;
      loadBefore(): Promise<void> | void;
      loadBeforeError?: string | null;
      retryLoadBefore?(): Promise<void> | void;
    };
    loadFullBlock?(blockId: string): Promise<boolean>;
    onVisibleTurnIdsChange?(turnIds: ReadonlySet<string>, ownerId?: string): void;
  };
  composer: {
    placeholder?: string;
    workingDirectory?: ChatContract["core"]["composer"]["workingDirectory"];
    runtimeMode?: ChatContract["core"]["composer"]["runtimeMode"];
    terminalDoor?: ChatContract["core"]["composer"]["terminalDoor"];
    compactAction?: ChatContract["core"]["composer"]["compactAction"];
    inspectBrief?: ChatContract["core"]["composer"]["inspectBrief"];
    inspectBriefUnavailableReason?: ChatContract["core"]["composer"]["inspectBriefUnavailableReason"];
    projectScope?: ChatContract["core"]["composer"]["projectScope"];
    channelFooter?: ChatContract["core"]["composer"]["channelFooter"];
    readonly?: boolean;
    inFlight?: boolean;
    prepareSubmit?(input: ChatInput): ChatInput;
    submit(input: ChatInput): Promise<void> | void;
    defaultSubmitMode?: "submit" | "steer";
    queuesWhileReconnecting?: boolean;
    steer?(input: ChatInput): Promise<void> | void;
    retryOutgoing?(rowId: string): Promise<void> | void;
    dismissOutgoing?(rowId: string): Promise<void> | void;
    /** `stopped`: confirmed. What the agent does after it is new work. */
    stop?(): Promise<void | { alreadyIdle?: boolean; stopped?: boolean }> | void;
    redirectMode?: "native_steer" | "interrupt_and_send" | "none";
  };
  lifecycle?: {
    status?: ChatSessionStatus;
    ready?: boolean;
    backgroundWorkActive?: boolean;
    bootError?: string | null;
  };
  addOns?: {
    unavailableReason?: string;
    attachments?: ChatAddOnsContract["attachments"];
    commands?: ChatAddOnsContract["commands"];
    custom?: ChatPlaneCustomAddOn[];
    profile?: ChatProfileAddOnCapability;
    telemetry?: ChatAddOnsContract["telemetry"];
    subagents?: ChatAddOnsContract["subagents"];
    history?: ChatAddOnsContract["history"];
    queue?: ChatQueueAddOnCapability;
    controlRequests?: ChatControlRequestsAddOnCapability;
  };
};

export interface ChatPlaneContract {
  buildConversation(input: ChatPlaneBuildConversationInput): ChatContract;
  registerResolver(resolver: ChatPaneBindingResolver): () => void;
}

/**
 * The plugin host passes the activation's resolver lifetime (C13 §1). Every
 * resolver registered through this plane is stamped with its owner, fenced to
 * the plugin's namespace, and lives only as long as that lifetime; the plane
 * gives the plugin no handle on it. Without a lifetime the plane is the core
 * door and registers built-in resolvers.
 */
export function createChatPlaneContract(
  lifetime?: ChatPaneBindingResolverLifetime,
): ChatPlaneContract {
  return {
    buildConversation(input) {
      const fallbackAddOns = createUnavailableChatAddOns(
        input.addOns?.unavailableReason ??
          "plugin chat conversations carry no session add-ons",
      );
      const attachmentCapability =
        input.addOns?.attachments ?? fallbackAddOns.attachments;
      const submit = async (chatInput: ChatInput) => {
        const preparedInput =
          input.composer.prepareSubmit?.(chatInput) ?? chatInput;
        bindSendTrace(preparedInput.clientMessageId);
        const unsupportedAttachment = preparedInput.attachments?.find(
          (attachment) =>
            !attachmentCapability.available ||
            !attachmentCapability.kinds.includes(attachment.media_kind),
        );
        if (unsupportedAttachment) {
          const fallbackReason =
            unsupportedAttachment.media_kind === "file"
              ? "This conversation cannot send file attachments."
              : "This conversation cannot send image attachments.";
          throw new Error(
            attachmentCapability.available
              ? fallbackReason
              : (attachmentCapability.reason ?? fallbackReason),
          );
        }
        return input.composer.submit(preparedInput);
      };
      const steer = input.composer.steer
        ? async (chatInput: ChatInput) => {
            const unsupportedAttachment = chatInput.attachments?.find(
              (attachment) =>
                !attachmentCapability.available ||
                !attachmentCapability.kinds.includes(attachment.media_kind),
            );
            if (unsupportedAttachment) {
              const fallbackReason =
                unsupportedAttachment.media_kind === "file"
                  ? "This conversation cannot send file attachments."
                  : "This conversation cannot send image attachments.";
              throw new Error(
                attachmentCapability.available
                  ? fallbackReason
                  : (attachmentCapability.reason ?? fallbackReason),
              );
            }
            return input.composer.steer!(chatInput);
          }
        : undefined;
      return buildChatContract({
        core: {
          identity: input.identity,
          transcript: {
            hydrationStatus: "idle",
            projectionMode: "current_surface",
            viewport: null,
            messages: input.transcript.messages,
            rows: input.transcript.rows,
            toolCalls: [],
            snapshot: null,
            ...(input.transcript.pagination
              ? { pagination: input.transcript.pagination }
              : {}),
            ...(input.transcript.loadFullBlock
              ? { loadFullBlock: input.transcript.loadFullBlock }
              : {}),
            ...(input.transcript.onVisibleTurnIdsChange
              ? { onVisibleTurnIdsChange: input.transcript.onVisibleTurnIdsChange }
              : {}),
          },
          composer: {
            mode: "stream",
            readonly: input.composer.readonly ?? false,
            placeholder: input.composer.placeholder,
            ...(input.composer.workingDirectory
              ? { workingDirectory: input.composer.workingDirectory }
              : {}),
            ...(input.composer.runtimeMode === "headed" ||
            input.composer.runtimeMode === "headless"
              ? { runtimeMode: input.composer.runtimeMode }
              : {}),
            ...(input.composer.terminalDoor
              ? { terminalDoor: input.composer.terminalDoor }
              : {}),
            ...(input.composer.compactAction
              ? { compactAction: input.composer.compactAction }
              : {}),
            ...(input.composer.inspectBrief
              ? { inspectBrief: input.composer.inspectBrief }
              : {}),
            ...(input.composer.inspectBriefUnavailableReason
              ? { inspectBriefUnavailableReason: input.composer.inspectBriefUnavailableReason }
              : {}),
            ...(input.composer.projectScope
              ? { projectScope: input.composer.projectScope }
              : {}),
            ...(input.composer.channelFooter
              ? { channelFooter: input.composer.channelFooter }
              : {}),
            submit,
            ...(input.composer.defaultSubmitMode
              ? { defaultSubmitMode: input.composer.defaultSubmitMode }
              : {}),
            ...(input.composer.queuesWhileReconnecting ? { queuesWhileReconnecting: true } : {}),
            ...(steer ? { steer } : {}),
            ...(input.composer.retryOutgoing ? { retryOutgoing: input.composer.retryOutgoing } : {}),
            ...(input.composer.dismissOutgoing ? { dismissOutgoing: input.composer.dismissOutgoing } : {}),
            ...(input.composer.redirectMode
              ? { redirectMode: input.composer.redirectMode }
              : {}),
            // Only surfaces that wire a real interrupt path expose stop —
            // a blanket no-op here silently ate the visible session Stop
            // (LP11), and thread/DM must not gain a dead control.
            ...(input.composer.stop ? { stop: input.composer.stop } : {}),
          },
          lifecycle: {
            status: input.lifecycle?.status ?? "ready",
            ready: input.lifecycle?.ready ?? true,
            inFlight: input.composer.inFlight ?? false,
            ...(input.lifecycle?.backgroundWorkActive
              ? { backgroundWorkActive: true }
              : {}),
            bootError: input.lifecycle?.bootError ?? null,
            activeSessionMeta: null,
          },
        },
        addOns: {
          ...fallbackAddOns,
          attachments: attachmentCapability,
          custom: input.addOns?.custom ?? [],
          ...(input.addOns?.commands ? { commands: input.addOns.commands } : {}),
          ...(input.addOns?.telemetry ? { telemetry: input.addOns.telemetry } : {}),
          ...(input.addOns?.subagents ? { subagents: input.addOns.subagents } : {}),
          ...(input.addOns?.history ? { history: input.addOns.history } : {}),
          ...(input.addOns?.profile
            ? { profile: { available: true, ...input.addOns.profile } }
            : {}),
          ...(input.addOns?.controlRequests
            ? { controlRequests: { available: true, ...input.addOns.controlRequests } }
            : {}),
          ...(input.addOns?.queue
            ? { queue: { available: true, ...input.addOns.queue } }
            : {}),
        },
      });
    },
    // Only the resolver is taken from the caller; extra arguments are ignored.
    registerResolver(resolver) {
      return lifetime
        ? registerOwnedChatPaneBindingResolver(lifetime, resolver)
        : registerChatPaneBindingResolver(resolver);
    },
  };
}

/**
 * Opaque in revision 1. Read-only typed projections over sessions + PACT (capability
 * `kernel:sessions:read`). Members land alongside collaborator's backend host.
 */
export interface SessionReads {
  // TODO P1-3/P1-8: typed session/PACT projection reads.
}
