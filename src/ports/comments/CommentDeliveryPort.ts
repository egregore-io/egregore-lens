// Where a subject's comments can be sent (contract C40, "Sending to an
// agent"). The HOST builds it from the subject's project runtime links and
// the provider that links them (C35 `commentDelivery`); core comments code
// only reads it and never imports a provider, plugin or host module.
import type { CommentFileOwnerEndpoint, CommentRecipientInput } from "./CommentsPort";

/** Provider labels and older snapshots can repeat the raw link identity. */
export function agentDisplayName(value: unknown, targetId?: string, kind?: string): string | null {
  const name = typeof value === "string" ? value.trim() : "";
  return name && name !== targetId && name !== kind ? name : null;
}

/** One linked agent a comment can be sent to: one project runtime link. */
export type CommentDeliveryTarget = {
  /** The runtime link's id: the stable key of this target. */
  linkId: string;
  /** Display name: the provider's current name, else the link's stored label. */
  label: string;
  /** The exact runtime-link identity, copied verbatim (the C39 recipient). */
  recipient: CommentRecipientInput;
  /** File-only or unlinked direct roster routing, never a project runtime link. */
  direct?: CommentFileOwnerEndpoint;
  /** True when this target comes from the live connected roster without a project link (T-1073 / T-1055). */
  unlinked?: boolean;
  /** Keep an old linked selection resolvable, but do not offer a duplicate owner choice. */
  shadowedByRoster?: boolean;
  /** Presence as the provider projects it. Shown; never a reason to send or not. */
  state: "online" | "offline" | "unavailable" | "unresolved";
};

/**
 * A provider's answer for one send. `accepted` carries the receipt (the
 * host stamps `providerId` from its own registry); `refused` sent nothing;
 * `unknown` may have sent (a retry with the same key is safe).
 */
export type CommentDeliveryOutcome =
  | { status: "accepted"; providerId: string; messageId: string }
  | { status: "refused" | "unknown"; reason: string };

export type CommentDelivery = {
  /** The first project link/manager read is pending; the default recipient is not known yet. */
  loading?: boolean;
  /** Individual file comments can send only to the explicitly assigned direct owner. */
  fileOwnerOnly?: boolean;
  /** The subject project's linked agents, in stored order. */
  targets: readonly CommentDeliveryTarget[];
  /**
   * Live connected-Gateway agents that are not linked to this project (or when
   * the subject has no project): usable for `@mention` routing and projectless
   * ticket delivery without requiring a project runtime link (T-1073 / T-1055).
   */
  rosterTargets?: readonly CommentDeliveryTarget[];
  /** Saved display label of an exact project link, including while its provider is absent. */
  storedRecipientLabel?(recipient: CommentRecipientInput): string | null;
  /** The project's designated manager, while its exact runtime link is a current target (marked in the @ list; no default). */
  projectManagerLinkId: string | null;
  /**
   * The subject's OWNER, while it is a target here, else `null` (Owner 2026-12-10): every
   * comment goes to the owner plus the agents it @mentions, and the owner's chip leads.
   * A task's owner is its assignee (the ticket's Owner); a decision's is the project
   * manager; a file's is its assigned file owner.
   */
  ownerLinkId: string | null;
  /**
   * The owner's stored exact id (a task's assignee, a file's owner agent), whether or not it
   * is a live agent now; `null` or absent: no owner. With `ownerLinkId` null, a send says the
   * owner isn't reachable instead of skipping them silently (T-981, Owner 12-10). Never a name.
   */
  ownerId?: string | null;
  /** The stored owner's display name, when known (never used to route; only to say who). */
  ownerLabel?: string | null;
  /** Why there is nothing to send to (no project, no linked agent), else `null`. */
  unavailableReason: string | null;
  /** Send the exact text to one target through Nexus (an ordinary DM); `key` is the send's own. */
  send(
    target: CommentDeliveryTarget,
    message: { text: string; key: string; voiceContext?: import("@/ports/chat/ChatPort").ChatInput["voiceContext"] },
  ): Promise<CommentDeliveryOutcome>;
};
