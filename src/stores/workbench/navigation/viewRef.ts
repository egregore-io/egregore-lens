import {
  chatPaneBindingKey,
  isNameOnlyNexusChatBinding,
  NEXUS_CONVERSATION_RESOLVER_ID,
  type ChatPaneBinding,
} from "@/ui/workbench/protocol/chatPaneBinding";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import type { ContextScopeBinding } from "@/ui/workbench/protocol/contextScopeBinding";
import type { TerminalPaneBinding } from "@/ui/workbench/protocol/terminalBinding";

// AppPageId MUST stay identical to AppPaneContributionId
// (src/ui/workbench/protocol/appPanes.ts). If that union changes, change this.
export type AppPageId = "extensions" | "agents" | "profiles" | "scaffolds";

export type MarketplaceSubViewRef =
  | { kind: "catalog" }
  | { kind: "auxiliaries" }
  | { kind: "agent-current" }
  | { kind: "agent"; profileId: string }
  | { kind: "scaffold-profile"; profileId: string }
  | { kind: "scaffold-config"; profileId: string; scaffoldId: string };

// Canonical, typed, primitive-only params per kind — equality is structural.
export type ViewRef =
  | { kind: "files"; contextScopeBinding?: ContextScopeBinding }
  | { kind: "session"; sessionId: string }
  | { kind: "settings" }
  | { kind: "app-page"; page: AppPageId }
  | { kind: "marketplace"; page: "profiles" | "scaffolds"; subView: MarketplaceSubViewRef }
  | {
      kind: "extension-surface";
      extensionId: string;
      extensionSurfaceId: string;
      params: Record<string, string | number | boolean>;
      title?: string;
      /** Exact mounted instance id when derived from an existing surface;
       * excluded from viewRefKey so reopening a closed bound pane still
       * satisfies assertNavHeadMatchesView. */
      surfaceId?: string;
      /** Exact chat binding for moved/bound side-chat surfaces so Forward
       * preserves binding + center placement instead of opening an unbound
       * default-slot copy. */
      chatBinding?: ChatPaneBinding;
      /** C16 descriptive pane context carried through navigation/history for the
       * source pane. DESCRIPTIVE ONLY — deliberately EXCLUDED from viewRefKey /
       * viewRefEquals so it is never a nav dedupe/identity key (A2/I5). */
      paneContextBinding?: PaneContextBinding;
      /** A surface's own view state that joins Back/Forward without being a
       * surface param (e.g. the Control Center's tab and Nerve Center page).
       * Absent for the surface's default view; part of viewRefKey only when
       * non-empty, so existing keys are unchanged. See extensionSubView.ts. */
      subView?: Record<string, string | number | boolean>;
    }
  | {
      kind: "takeover";
      viewDefId: string;
      // The original activation params (e.g. projectId/sessionId for coding) so
      // the takeover can be RE-ACTIVATED from history, not just torn down.
      params: Record<string, string | number | boolean>;
    }
  | {
      kind: "terminal";
      /** The opaque terminal endpoint this main view is bound to. Identity
       * (viewRefKey) is providerId + endpointId ONLY; title/writable/metadata are
       * descriptive and deliberately EXCLUDED from nav identity. */
      terminalBinding: TerminalPaneBinding;
      title?: string;
    };

function canonicalParams(params: Record<string, string | number | boolean>): string {
  return JSON.stringify(
    Object.keys(params)
      .sort()
      .map((k) => [k, typeof params[k], params[k]]),
  );
}

function canonicalChatBinding(binding: ChatPaneBinding): string {
  try {
    return chatPaneBindingKey(binding);
  } catch {
    return JSON.stringify(binding);
  }
}

function canonicalNameOnlyNexusBinding(binding: ChatPaneBinding): string {
  const mode = binding.target.mode as "thread" | "dm" | "session";
  const target = (binding.target.target as string).trim();
  return canonicalChatBinding({
    resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
    target: { mode, target },
  });
}

function nameOnlyNexusParamsBinding(
  ref: Extract<ViewRef, { kind: "extension-surface" }>,
): ChatPaneBinding | null {
  if (
    ref.extensionId !== "lens.nexus" ||
    ref.extensionSurfaceId !== "nexus-conversation"
  ) {
    return null;
  }
  const keys = Object.keys(ref.params);
  if (keys.length !== 2) return null;
  const mode = ref.params.mode;
  const target = ref.params.target;
  if (
    (mode !== "thread" && mode !== "dm" && mode !== "session") ||
    typeof target !== "string" ||
    target.trim().length === 0
  ) {
    return null;
  }
  return {
    resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
    target: { mode, target: target.trim() },
  };
}

export function viewRefKey(ref: ViewRef): string {
  switch (ref.kind) {
    case "files":
      // Browse/edit, contents, and tabs are faces of the same pane, not
      // separate destinations in workbench history.
      return "files";
    case "settings":
      return "settings";
    case "session":
      return `session:${ref.sessionId}`;
    case "app-page":
      return `app:${ref.page}`;
    case "marketplace":
      return `market:${ref.page}:${JSON.stringify(ref.subView)}`;
    case "extension-surface": {
      if (ref.chatBinding) {
        if (
          ref.extensionId === "lens.nexus" &&
          ref.extensionSurfaceId === "nexus-conversation" &&
          isNameOnlyNexusChatBinding(ref.chatBinding)
        ) {
          return `ext:${ref.extensionId}:${ref.extensionSurfaceId}:name-only:${canonicalNameOnlyNexusBinding(ref.chatBinding)}`;
        }
        return `ext:${ref.extensionId}:${ref.extensionSurfaceId}:${canonicalChatBinding(ref.chatBinding)}`;
      }
      const nameOnlyBinding = nameOnlyNexusParamsBinding(ref);
      if (nameOnlyBinding) {
        return `ext:${ref.extensionId}:${ref.extensionSurfaceId}:name-only:${canonicalNameOnlyNexusBinding(nameOnlyBinding)}`;
      }
      const base = `ext:${ref.extensionId}:${ref.extensionSurfaceId}:${canonicalParams(ref.params)}`;
      return ref.subView && Object.keys(ref.subView).length > 0
        ? `${base}:sub:${canonicalParams(ref.subView)}`
        : base;
    }
    case "takeover":
      return `take:${ref.viewDefId}:${canonicalParams(ref.params)}`;
    case "terminal":
      // Endpoint identity ONLY — title/writable/metadata are descriptive, not identity.
      return `term:${ref.terminalBinding.endpoint.providerId}:${ref.terminalBinding.endpoint.endpointId}`;
  }
}

export function viewRefEquals(a: ViewRef, b: ViewRef): boolean {
  return a.kind === b.kind && viewRefKey(a) === viewRefKey(b);
}
