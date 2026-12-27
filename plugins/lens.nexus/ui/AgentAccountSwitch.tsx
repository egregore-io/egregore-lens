/** Choosing another account for one agent, the same window wherever its account stands. */
import { isRemoteMember, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";
import { useAgentAccounts } from "./components/agentShared";
import { AccountDialog } from "./components/profile/AccountDialog";

const NOTHING = () => {};

export function AgentAccountSwitch({ ui, member, onChanged = NOTHING, onClose }: {
  ui: NexusUi;
  member: NexusMember;
  /** Nexus has taken the other account; it counts from the next start. */
  onChanged?: () => void;
  onClose: () => void;
}) {
  const harness = member.agent?.trim() ?? "";
  const accounts = useAgentAccounts(ui, isRemoteMember(member) ? null : member.agentId, harness);
  return <AccountDialog ui={ui} member={member} harness={harness} accounts={accounts} onChanged={onChanged} onClose={onClose} />;
}
