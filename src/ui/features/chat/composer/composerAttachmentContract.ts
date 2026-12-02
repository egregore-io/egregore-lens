import type { ClipboardEvent, DragEvent } from "react";
import type { ChatMediaAttachment, SendMode } from "@/ports/chat/ChatPort";
import {
  SUPPORTED_IMAGE_ACCEPT,
  type ComposerImageAttachment,
} from "@/ui/features/chat/attachments/useImageAttachment";

export type ComposerAttachmentKind = "image";

export type ComposerAttachmentCapability = {
  kinds: readonly ComposerAttachmentKind[];
  accept: typeof SUPPORTED_IMAGE_ACCEPT;
  modelCanAttachImages: boolean | null;
  runtimeAvailable: boolean;
  surfaceAvailable: boolean;
  unavailableReason: string | null;
};

export type ComposerAttachmentDraft = {
  attachments: readonly ComposerImageAttachment[];
  outgoingAttachments: readonly ChatMediaAttachment[];
  error: string | null;
  controls: {
    attachImageFile(file: File | null): Promise<void>;
    removeAttachment(id: string): void;
    clearAttachments(): void;
    handlePaste(event: ClipboardEvent<HTMLElement>): void;
    handleDrop(event: DragEvent<HTMLElement>): void;
    handleDragOver(event: DragEvent<HTMLElement>): void;
  };
};

export type ComposerSubmitPayload = {
  text: string;
  attachments: readonly ChatMediaAttachment[];
  mode?: SendMode;
};

export type ComposerSurfaceAttachmentRecord = {
  surface: string;
  component: string;
  usesSharedAttachmentCore: boolean;
  submitShape:
    | "ComposerInput"
    | "Composer"
    | "shared-hook-custom-submit"
    | "declared-unavailable";
  clearsDraft: "after-success-only";
  preservesOnFailure: true;
};

export const COMPOSER_SURFACE_ATTACHMENT_IDS = [
  "core.chatSurface",
  "core.dockedComposer",
  "core.floatingOverlay",
  "core.floatingWindow",
  "nexus.conversation",
  "extension.actionBoardAssistant",
  "extension.assistantComposer",
] as const;

export type ComposerSurfaceAttachmentId =
  (typeof COMPOSER_SURFACE_ATTACHMENT_IDS)[number];

export const COMPOSER_SURFACE_ATTACHMENT_RECORDS = {
  "core.chatSurface": {
    surface: "core chat pane",
    component: "src/ui/features/chat/ChatSurface.tsx",
    usesSharedAttachmentCore: true,
    submitShape: "Composer",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
  "core.dockedComposer": {
    surface: "docked chat composer",
    component: "src/ui/features/chat/composer/Composer.tsx",
    usesSharedAttachmentCore: true,
    submitShape: "ComposerInput",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
  "core.floatingOverlay": {
    surface: "floating overlay chat composer",
    component: "src/ui/features/chat/FloatingChatOverlay.tsx",
    usesSharedAttachmentCore: true,
    submitShape: "ComposerInput",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
  "core.floatingWindow": {
    surface: "floating window chat composer",
    component: "src/ui/features/chat/FloatingChatWindow.tsx",
    usesSharedAttachmentCore: true,
    submitShape: "ComposerInput",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
  "nexus.conversation": {
    surface: "nexus conversation composer",
    component: "plugins/lens.nexus/ui/components/Conversation.tsx",
    usesSharedAttachmentCore: true,
    submitShape: "shared-hook-custom-submit",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
  "extension.actionBoardAssistant": {
    surface: "action-board assistant composer",
    component: "src/ui/extensions/action-board/ActionBoardAssistantBar.tsx",
    usesSharedAttachmentCore: false,
    submitShape: "declared-unavailable",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
  "extension.assistantComposer": {
    surface: "extension assistant composer primitive",
    component: "src/ui/extensions/chat.tsx",
    usesSharedAttachmentCore: false,
    submitShape: "declared-unavailable",
    clearsDraft: "after-success-only",
    preservesOnFailure: true,
  },
} satisfies Record<
  ComposerSurfaceAttachmentId,
  ComposerSurfaceAttachmentRecord
>;

export const COMPOSER_SURFACE_ATTACHMENT_SOURCE_FILES = {
  "core.chatSurface": ["src/ui/features/chat/ChatSurface.tsx"],
  "core.dockedComposer": ["src/ui/features/chat/composer/Composer.tsx"],
  "core.floatingOverlay": ["src/ui/features/chat/FloatingChatOverlay.tsx"],
  "core.floatingWindow": ["src/ui/features/chat/FloatingChatWindow.tsx"],
  "nexus.conversation": [
    "plugins/lens.nexus/ui/chatContract.ts",
    "plugins/lens.nexus/ui/components/Conversation.tsx",
  ],
  "extension.actionBoardAssistant": [
    "src/ui/extensions/action-board/ActionBoardAssistantBar.tsx",
  ],
  "extension.assistantComposer": ["src/ui/extensions/chat.tsx"],
} satisfies Record<ComposerSurfaceAttachmentId, readonly string[]>;
