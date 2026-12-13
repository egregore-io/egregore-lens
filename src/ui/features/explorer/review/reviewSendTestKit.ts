// Test-only helpers for the review surfaces' simple send (T-981, Owner 12-10). Imported by tests.
import { vi } from "vitest";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient, type CommentAddressInput } from "@/ports/comments/CommentsPort";

export const KIT_GATEWAY = "http://127.0.0.1:8765";

/** A live (or not) roster agent, reached directly through the local Gateway. */
export function rosterAgent(
  agentId: string,
  label: string,
  state: CommentDeliveryTarget["state"] = "online",
): CommentDeliveryTarget {
  const direct = { providerId: "lens.nexus", gatewayUrl: KIT_GATEWAY, agentId, node: null };
  return { linkId: `roster:${agentId}`, label, state, recipient: directAgentRecipient(direct), direct, unlinked: true };
}

/** A project-linked agent. */
export function linkedAgent(
  linkId: string,
  label: string,
  targetId: string,
  projectId = "p",
  state: CommentDeliveryTarget["state"] = "online",
): CommentDeliveryTarget {
  return { linkId, label, state, recipient: { projectId, kind: "nexus-agent", source: KIT_GATEWAY, targetId } };
}

/**
 * Nexus's DM: accepts every send, except labels in `refuse`, answered with that error text.
 * `calls` lists `[label, text]` per send, in order.
 */
export function nexusSend(refuse: Record<string, string> = {}) {
  const calls: [string, string][] = [];
  const send = vi.fn(async (target: CommentDeliveryTarget, message: { text: string; key: string }): Promise<CommentDeliveryOutcome> => {
    calls.push([target.label, message.text]);
    const error = refuse[target.label];
    return error
      ? { status: "refused", reason: error }
      : { status: "accepted", providerId: "lens.nexus", messageId: `m-${calls.length}` };
  });
  return { send, calls };
}

export function kitDelivery(
  targets: readonly CommentDeliveryTarget[],
  {
    rosterTargets = [],
    owner = null,
    ownerId,
    send = nexusSend().send,
  }: {
    rosterTargets?: readonly CommentDeliveryTarget[];
    owner?: CommentDeliveryTarget | null;
    ownerId?: string | null;
    send?: CommentDelivery["send"];
  } = {},
): CommentDelivery {
  return {
    targets,
    rosterTargets,
    projectManagerLinkId: null,
    ownerLinkId: owner?.linkId ?? null,
    ownerId: ownerId ?? (owner ? owner.direct?.agentId ?? owner.recipient.targetId : null),
    unavailableReason: null,
    loading: false,
    send,
  };
}

/**
 * The comments store's `addressEntry` + `recordReceipt`: each addressed recipient gets the
 * comment's message (`textOf(entryId)`, the note's text) and its own row.
 */
export function addressingPort(textOf: (entryId: string) => string = (entryId) => `comment ${entryId}`) {
  return {
    addressEntry: vi.fn(async (entryId: string, recipients: readonly CommentAddressInput[]) => ({
      entryId,
      entryAlias: "TH-1#1",
      recipients: recipients.map((asked) => ({
        snapshotId: `${entryId}:${asked.label}`,
        recipient: asked.recipient,
        label: asked.label,
        deliveryState: null,
        message: textOf(entryId),
      })),
    })),
    recordReceipt: vi.fn(async () => undefined),
  };
}
