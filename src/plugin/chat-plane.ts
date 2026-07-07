import type {
  ChatAddOnsContract,
  ChatContract,
  ChatCustomAddOnContract,
  ChatIdentityContract,
  ChatProfileAddOnCapability,
} from "@/ui/workbench/contracts";
import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "@/ui/workbench/contracts";
import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import type { ChatInput, ChatSessionStatus } from "@/ports/chat/ChatPort";
import { registerChatPaneBindingResolver } from "@/ui/workbench/protocol";
import type { ChatPaneBindingResolver } from "@/ui/workbench/protocol";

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
  };
  composer: {
    placeholder?: string;
    readonly?: boolean;
    inFlight?: boolean;
    submit(input: ChatInput): Promise<void> | void;
  };
  lifecycle?: {
    status?: ChatSessionStatus;
    ready?: boolean;
    bootError?: string | null;
  };
  addOns?: {
    unavailableReason?: string;
    attachments?: ChatAddOnsContract["attachments"];
    custom?: ChatPlaneCustomAddOn[];
    profile?: ChatProfileAddOnCapability;
  };
};

export interface ChatPlaneContract {
  buildConversation(input: ChatPlaneBuildConversationInput): ChatContract;
  registerResolver(resolver: ChatPaneBindingResolver): () => void;
}

export function createChatPlaneContract(): ChatPlaneContract {
  return {
    buildConversation(input) {
      const fallbackAddOns = createUnavailableChatAddOns(
        input.addOns?.unavailableReason ??
          "plugin chat conversations carry no session add-ons",
      );
      const attachmentCapability =
        input.addOns?.attachments ?? fallbackAddOns.attachments;
      const submit = async (chatInput: ChatInput) => {
        const unsupportedAttachmentReason =
          attachmentCapability.available
            ? "This conversation cannot send image attachments."
            : attachmentCapability.reason ??
              "This conversation cannot send image attachments.";
        const hasUnsupportedAttachment =
          chatInput.attachments?.some(
            (attachment) =>
              attachment.media_kind === "image" &&
              (!attachmentCapability.available ||
                !attachmentCapability.kinds.includes("image")),
          ) ?? false;
        if (hasUnsupportedAttachment) {
          throw new Error(unsupportedAttachmentReason);
        }
        return input.composer.submit(chatInput);
      };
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
          },
          composer: {
            mode: "stream",
            readonly: input.composer.readonly ?? false,
            placeholder: input.composer.placeholder,
            submit,
            stop() {},
          },
          lifecycle: {
            status: input.lifecycle?.status ?? "ready",
            ready: input.lifecycle?.ready ?? true,
            inFlight: input.composer.inFlight ?? false,
            bootError: input.lifecycle?.bootError ?? null,
            activeSessionMeta: null,
          },
        },
        addOns: {
          ...fallbackAddOns,
          attachments: attachmentCapability,
          custom: input.addOns?.custom ?? [],
          ...(input.addOns?.profile
            ? { profile: { available: true, ...input.addOns.profile } }
            : {}),
        },
      });
    },
    registerResolver(resolver) {
      return registerChatPaneBindingResolver(resolver);
    },
  };
}

/**
 * Opaque in v1. Read-only typed projections over sessions + PACT (capability
 * `kernel:sessions:read`). Members land alongside felix's backend host.
 */
export interface SessionReads {
  // TODO P1-3/P1-8: typed session/PACT projection reads.
}
