import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { resolveMentionTargets } from "@/ui/features/comments/sendComment";
import { isHumanMember, remoteNodeOf } from "./model";
import type { NexusUi } from "./runtime";
import { isRosterCurrentForAuthority, isThreadsCurrentForAuthority, type NexusSnapshot } from "./store";

function agents(snapshot: NexusSnapshot) {
  return isRosterCurrentForAuthority(snapshot)
    ? snapshot.members.filter(member => member.agentId?.trim() && !isHumanMember(member) &&
      (!member.kind || member.kind === "agent" || member.kind.endsWith(".agent")))
    : [];
}

export function chatMentionControl(snapshot: NexusSnapshot): CommentMentionControl {
  const candidates = agents(snapshot).map(member => ({
    key: JSON.stringify([remoteNodeOf(member), member.agentId]),
    seed: member.agentId!, label: member.name, projectId: null, pm: false,
  }));
  const counts = new Map<string, number>();
  for (const { label } of candidates) {
    const key = label.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ambiguous = new Set(candidates.filter(c => counts.get(c.label.toLowerCase()) !== 1).map(c => c.key));
  return {
    candidates,
    reachOf: key => ambiguous.has(key)
      ? { notified: false, reason: "More than one live agent has this name. No extra DM will be sent." }
      : { notified: true, reason: null },
  };
}

/** Resolve at dispatch, never from the picker. Nexus posts already reach channel
 * members. Only the authored words may leave the lane in an additional DM. */
export function afterChatAccepted(
  ui: NexusUi, mode: "dm" | "thread", target: string, authored: string, primaryId?: string | null,
) {
  const snapshot = ui.store.getSnapshot();
  const gatewayUrl = snapshot.status?.gatewayUrl;
  const roster = agents(snapshot);
  const channel = mode === "thread" && isThreadsCurrentForAuthority(snapshot)
    ? snapshot.threads.find(thread => thread.name === target) : undefined;
  const covered = new Set((mode === "dm" ? [target] : channel?.members ?? []).map(name => name.toLowerCase()));
  const resolved = resolveMentionTargets(authored, roster, m => m.name,
    m => JSON.stringify([remoteNodeOf(m), m.agentId]), { skip: name => covered.has(name) });
  const errors = resolved.errors.map(error => error.reason);
  const recipients = resolved.targets.filter(member => member.agentId !== primaryId).map(member => ({
    target: member.name, agentId: member.agentId!, node: remoteNodeOf(member), gatewayUrl,
  }));
  return async () => {
    const live = ui.store.getSnapshot();
    if (!gatewayUrl || live.status?.gatewayUrl !== gatewayUrl || live.sourceEpoch !== snapshot.sourceEpoch ||
      live.status.sourceGeneration !== snapshot.status?.sourceGeneration || ui.store.replacingPublishedAuthority ||
      live.status.writeAuthenticated === false || !isRosterCurrentForAuthority(live) || (mode === "thread" && !channel)) {
      if (recipients.length || errors.length) ui.ctx.fail("Mentions", new Error("Could not verify recipients. No extra DMs sent."));
      return;
    }
    await Promise.all(recipients.map(async dmRecipient => {
      try {
        await ui.send("dm", dmRecipient.target, authored.trim(), { dmRecipient });
      } catch (error) {
        errors.push(`@${dmRecipient.target}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    // A secondary failure never turns an accepted primary into a retryable send.
    if (errors.length) ui.ctx.fail("Mentions", new Error(errors.join(" ")));
  };
}
