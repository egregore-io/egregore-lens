// Open an agent's chat from a roster row: the rail, the phone left drawer and
// the phone agent switcher (T-1750) all go through here.
import { resolveCurrentAgentOpenAuthority } from "./components/AgentContextMenu";
import { isRemoteMember, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";

export type RosterOpenSource = {
  /** The connected Gateway when the row was drawn. */
  gatewayUrl: string | null;
  sourceEpoch: number;
  offline: boolean;
  /** The phone's roster preview Gateway when the row was drawn. */
  previewGateway?: string | null;
};

export function openRosterAgent(ui: NexusUi, member: NexusMember, source: RosterOpenSource): void {
  if (source.previewGateway) {
    previewRosterAgent(ui, member, source.previewGateway, source.sourceEpoch);
    return;
  }
  if (source.offline) {
    ui.openAgentSession(member.name, {
      agentId: member.agentId ?? "",
      sessionId: member.sessionId,
      ...(source.gatewayUrl ? { gatewayUrl: source.gatewayUrl } : {}),
      ...(member.node ? { node: member.node } : {}),
    });
    return;
  }
  const target = resolveCurrentAgentOpenAuthority({
    snapshot: ui.store.getSnapshot(),
    capturedGatewayUrl: source.gatewayUrl,
    capturedSourceEpoch: source.sourceEpoch,
    member,
  });
  if (!target) return;
  ui.openAgentSession(target.name, target.authority);
}

/** Navigation only: avoid live-successor resolution, draft transfer and
 * Brief opening. The linked conversation waits for the actual roster. */
function previewRosterAgent(ui: NexusUi, member: NexusMember, previewGateway: string, sourceEpoch: number): void {
  const current = ui.store.getSnapshot();
  if (previewGateway !== ui.store.phoneRosterPreviewGateway ||
      current.sourceEpoch !== sourceEpoch || isRemoteMember(member) ||
      !member.agentId?.trim() || !member.sessionId.trim()) return;
  const matching = current.members.filter(row => !isRemoteMember(row) &&
    row.agentId === member.agentId && row.sessionId === member.sessionId);
  if (matching.length !== 1 || matching[0] !== member) return;
  ui.openConversation("session", member.name, {
    agentId: member.agentId, sessionId: member.sessionId, gatewayUrl: previewGateway,
  }, { moveToRegion: true });
}
