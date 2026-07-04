export type FailureSurfaceKind =
  | "interaction-log"
  | "toast"
  | "inline-alert"
  | "activation-state"
  | "rethrow";

export type FailureOwner =
  | "core"
  | "workbench"
  | "session"
  | "composer"
  | `plugin:${string}`;

export type FailureSurfaceRecord = {
  kind: "surfaced";
  owner: FailureOwner;
  area: string;
  action: string;
  userMessage: string;
  detail: string | null;
  surfaces: readonly FailureSurfaceKind[];
  inlineTarget?: {
    role: "alert";
    container: string;
  };
  toast: boolean;
  logInteraction: true;
  rethrow: boolean;
};

export type FailureExemptionReason =
  | "background-probe"
  | "capability-detection"
  | "optional-cache"
  | "best-effort-prefetch";

export type FailureExemptionRecord = {
  kind: "exempt";
  owner: FailureOwner;
  action: string;
  reason: FailureExemptionReason;
  userVisible: false;
  fallback: string;
};

export type FailureCatchSiteRecord =
  | FailureSurfaceRecord
  | FailureExemptionRecord;

export type FailureCatchSiteId =
  | "core.userAction.runUserAction"
  | "plugin.backendFailureReporter"
  | "plugin.ctx.fail"
  | "plugin.activation.inlinePanel"
  | "plugin.lensNexus.conversationHistory"
  | "plugin.lensNexus.conversationSend"
  | "composer.input.customSubmit"
  | "composer.input.contractSubmit"
  | "composer.imageAttachment.runtimeWrite"
  | "wire.snapshotBoot";

export const FAILURE_CATCH_SITE_RECORDS = {
  "core.userAction.runUserAction": {
    kind: "surfaced",
    owner: "core",
    area: "user-actions",
    action: "runUserAction",
    userMessage: "User action failed",
    detail: null,
    surfaces: ["interaction-log", "toast"],
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "plugin.backendFailureReporter": {
    kind: "surfaced",
    owner: "core",
    area: "plugins",
    action: "backend.invoke",
    userMessage: "Plugin backend action failed",
    detail: null,
    surfaces: ["interaction-log"],
    toast: false,
    logInteraction: true,
    rethrow: true,
  },
  "plugin.ctx.fail": {
    kind: "surfaced",
    owner: "core",
    area: "plugins",
    action: "ctx.fail",
    userMessage: "Plugin action failed",
    detail: null,
    surfaces: ["interaction-log", "toast"],
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "plugin.activation.inlinePanel": {
    kind: "surfaced",
    owner: "core",
    area: "plugins",
    action: "activation",
    userMessage: "Plugin failed to activate",
    detail: null,
    surfaces: ["activation-state", "inline-alert"],
    inlineTarget: {
      role: "alert",
      container: "lens-plugin-gate-error",
    },
    toast: false,
    logInteraction: true,
    rethrow: false,
  },
  "plugin.lensNexus.conversationHistory": {
    kind: "surfaced",
    owner: "plugin:lens.nexus",
    area: "nexus",
    action: "nexus.history",
    userMessage: "Could not load conversation",
    detail: "errorMessage(error)",
    surfaces: ["interaction-log", "toast", "inline-alert"],
    inlineTarget: {
      role: "alert",
      container: "nx-conversation-error",
    },
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "plugin.lensNexus.conversationSend": {
    kind: "surfaced",
    owner: "plugin:lens.nexus",
    area: "nexus",
    action: "nexus.send",
    userMessage: "Could not send message",
    detail: null,
    surfaces: ["interaction-log", "toast"],
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "composer.input.customSubmit": {
    kind: "surfaced",
    owner: "composer",
    area: "composer",
    action: "custom-submit",
    userMessage: "Could not send message",
    detail: null,
    surfaces: ["interaction-log", "toast"],
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "composer.input.contractSubmit": {
    kind: "surfaced",
    owner: "composer",
    area: "composer",
    action: "contract-submit",
    userMessage: "Could not send message",
    detail: null,
    surfaces: ["interaction-log", "toast"],
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "composer.imageAttachment.runtimeWrite": {
    kind: "surfaced",
    owner: "composer",
    area: "composer",
    action: "attach-image",
    userMessage: "Could not attach image",
    detail: null,
    surfaces: ["interaction-log", "toast", "inline-alert"],
    inlineTarget: {
      role: "alert",
      container: "lens-composer-attachment-error",
    },
    toast: true,
    logInteraction: true,
    rethrow: false,
  },
  "wire.snapshotBoot": {
    kind: "surfaced",
    owner: "workbench",
    area: "wire",
    action: "snapshot-boot",
    userMessage: "Wire snapshot boot failed",
    detail: "error.message",
    surfaces: ["inline-alert"],
    inlineTarget: {
      role: "alert",
      container: "pre",
    },
    toast: false,
    logInteraction: true,
    rethrow: false,
  },
} satisfies Record<FailureCatchSiteId, FailureCatchSiteRecord>;

export const FAILURE_SURFACING_GATE_FILES = [
  "src/stores/userActions/userActionErrors.ts",
  "src/plugin/registerManifestPlugins.tsx",
  "plugins/lens.nexus/ui/components/Conversation.tsx",
  "src/ui/features/chat/composer/ComposerInput.tsx",
  "src/ui/features/chat/attachments/useImageAttachment.ts",
  "src/testing/wire/WireApp.tsx",
] as const;
