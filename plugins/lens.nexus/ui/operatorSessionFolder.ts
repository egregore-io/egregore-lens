import { isHumanMember, isRemoteMember, type NexusMember, type NexusRuntime } from "./model";
import { gatewaySourceProblem } from "./projectNexusLinkWrite";

type SessionOwner = Readonly<{
  gatewayUrl?: string | null;
  agentId: string;
  sessionId: string;
  node?: string;
}>;

/** Callers supply the member read for this exact Gateway/visit, never a
 * retained roster from another source. No peer or remote server can provide
 * the operator's local Shell identity, even if its IDs match. */
export function isLocalOperatorSession(
  owner: SessionOwner | undefined | null,
  member: NexusMember | undefined | null,
): boolean {
  return Boolean(owner?.agentId && owner.sessionId && !owner.node && !gatewaySourceProblem(owner.gatewayUrl)
    && member && !isRemoteMember(member) && !isHumanMember(member)
    && member.agentId === owner.agentId && member.sessionId === owner.sessionId);
}

/** Read the launch folder reported for this exact runtime. Do not derive it
 * from a name, construct a Nexus state path, or take a peer's reported cwd. */
export function localOperatorSessionFolder(
  owner: SessionOwner | undefined | null,
  member: NexusMember | undefined | null,
  runtime: Pick<NexusRuntime, "agentId" | "runtimeId" | "remote" | "node" | "cwd"> | undefined | null,
): string | undefined {
  if (!owner || !isLocalOperatorSession(owner, member) || !runtime || isRemoteMember(runtime)
    || runtime.agentId !== owner.agentId || runtime.runtimeId !== owner.sessionId) return;
  const folder = runtime.cwd;
  if (folder && folder.startsWith("/") && !folder.startsWith("//") && !/[\u0000-\u001f\u007f]/.test(folder)) {
    return folder;
  }
}
