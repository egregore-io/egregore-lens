// Small pieces shared by the Manager pages.
import { formatHarnessLabel } from "@/ui/features/references/chips/HarnessIcon";
import { Identicon } from "../identicon";

export interface NexusManagerMemberOption {
  agentId: string;
  name: string;
  harness?: string;
  /** "Builder · Lens": job role and project, when known. */
  role?: string;
  /** Avatar seed for the agent's identicon. */
  avatar?: string;
}

export function harnessName(harness: string) {
  return formatHarnessLabel(harness) ?? harness;
}

export function joinNames(names: readonly string[]) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function AgentAvatar({ seed }: { seed: string }) {
  return (
    <span className="nx-agent-av">
      <Identicon name={seed} />
    </span>
  );
}
