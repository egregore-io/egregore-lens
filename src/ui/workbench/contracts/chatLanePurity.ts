/**
 * Session-lane purity — contract C10.
 * Spec: docs/contracts/session-lane-purity.md
 *
 * A chat whose presentation is "conversation" (the default) is a PLAIN 1:1
 * chat: no custom composer add-ons, no plugin LANE chrome. Only
 * non-conversation presentations ("thread") may carry composer add-ons.
 *
 * AMENDED 2026-07-05 (Owner's D5 ruling, post-dates the original ratification):
 * per-ROW plugin render kinds ARE permitted in conversation lanes — a session
 * turn carrying <nexus> bus blocks renders as the D5 signal tile. Row
 * decoration is registry-gated (C3: unregistered kinds fall back to default
 * rendering), so the lane's chrome stays core; only individual rows upgrade.
 *
 * Prime law: this module never names a plugin kind. "Plugin kind" is defined
 * structurally — any renderKind outside BuiltInChatRenderKind.
 */
import type { BuiltInChatRenderKind, ChatRenderKind } from "@/lib/types";
import type { ChatContract, ChatPresentation } from "./types";

// Exhaustive by construction: adding a BuiltInChatRenderKind member without a
// row here fails tsc (the C1/C8/C9 drift-gate pattern).
const BUILT_IN_RENDER_KINDS = {
  user_message: true,
  assistant_message: true,
  tool_request: true,
  tool_response: true,
  tool_summary: true,
  worker_context_copy: true,
  peer_ingress: true,
  peer_thought: true,
  internal_thought: true,
  provider_reasoning: true,
  provider_reasoning_opaque: true,
  notification: true,
  unknown_xml: true,
} satisfies Record<BuiltInChatRenderKind, true>;

function isBuiltInRenderKind(kind: ChatRenderKind): boolean {
  return Object.prototype.hasOwnProperty.call(BUILT_IN_RENDER_KINDS, kind);
}

export type LanePurity = {
  presentation: ChatPresentation;
  /** renderKinds present in the transcript that are NOT built-in. */
  pluginRowKinds: string[];
  /** addOns.custom ids present. */
  customAddOns: string[];
};

export function deriveLanePurity(contract: ChatContract): LanePurity {
  const presentation: ChatPresentation =
    contract.core.identity.presentation ?? "conversation";
  const pluginRowKinds = new Set<string>();
  for (const message of contract.core.transcript.messages) {
    if (message.renderKind && !isBuiltInRenderKind(message.renderKind)) {
      pluginRowKinds.add(message.renderKind);
    }
  }
  for (const row of contract.core.transcript.rows) {
    if (
      row.kind === "message" &&
      row.renderKind &&
      !isBuiltInRenderKind(row.renderKind)
    ) {
      pluginRowKinds.add(row.renderKind);
    }
  }
  return {
    presentation,
    pluginRowKinds: [...pluginRowKinds].sort(),
    customAddOns: contract.addOns.custom.map((addOn) => addOn.id).sort(),
  };
}

/**
 * DEV hard error when a conversation-presentation contract carries plugin
 * decoration. Production never throws — unknown kinds already fall back to
 * default rendering per the renderer-registry contract (C3).
 */
export function assertChatLanePurity(contract: ChatContract): ChatContract {
  if (!import.meta.env.DEV) return contract;
  const purity = deriveLanePurity(contract);
  if (purity.presentation !== "conversation") return contract;
  // Per-row renderKinds are allowed (D5 amendment) — only composer add-ons
  // constitute lane chrome in a conversation-presentation chat.
  if (purity.customAddOns.length === 0) return contract;
  throw new Error(
    `[contract:session-lane-purity] chat "${contract.core.identity.chatId}" has presentation "conversation" but carries custom add-ons: ${purity.customAddOns.join(
      ", ",
    )}. Composer add-ons require a non-conversation presentation ` +
      `(docs/contracts/session-lane-purity.md).`,
  );
}
