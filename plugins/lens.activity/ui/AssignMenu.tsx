import { useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Identicon,
} from "@/ui/design/primitives";

export type AssignableAgent = Readonly<{
  id: string; name: string; inProject: boolean;
  /** Another agent has the same name: what tells this one apart. */
  apart?: string;
}>;

/** The agents one can choose from, those of the project first. */
export function assignableAgents({ targets, rosterTargets = [] }: Pick<CommentDelivery, "targets" | "rosterTargets">): readonly AssignableAgent[] {
  const byId = new Map<string, AssignableAgent>();
  for (const target of [...targets, ...rosterTargets]) {
    const id = target.direct?.agentId ?? target.recipient.targetId;
    if (!id || target.memberKind === "human" || byId.has(id)) continue;
    byId.set(id, {
      id, name: target.label, inProject: targets.includes(target) && !target.direct && !target.unlinked,
      apart: target.state === "online" ? "online" : "offline",
    });
  }
  const sorted = [...byId.values()].sort((a, b) =>
    Number(b.inProject) - Number(a.inProject) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const same = new Map<string, number>();
  return sorted.map(({ apart, ...agent }) => {
    if (sorted.filter(({ name }) => name === agent.name).length === 1) return agent;
    const nth = (same.get(agent.name) ?? 0) + 1;
    same.set(agent.name, nth);
    return { ...agent, apart: `${nth}, ${apart}` };
  });
}

/** Who builds or reviews a change. Pressed, another one can be chosen. */
export function AssignMenu({ role, name, now, chosen, agents, without, onAssign, children }: {
  role: "builder" | "reviewer";
  /** Who it is now; empty where nobody is known. */
  name: string;
  /** The same by id: two agents can have one name. */
  now: readonly string[];
  /** A person chose this one. */
  chosen: boolean;
  agents: readonly AssignableAgent[];
  /** Left out of the list: the builder does not review. */
  without?: string;
  /** Answers with what the ticket could not take over, in words. */
  onAssign(agentId: string | null): Promise<string | null>;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Assigned, but the ticket did not follow. It is said as long as this one is still assigned.
  const [behind, setBehind] = useState<{ words: string; agentId: string | null } | null>(null);
  const choose = (agentId: string | null) => {
    setBusy(true);
    setError("");
    setBehind(null);
    onAssign(agentId)
      .then((words) => setBehind(words ? { words, agentId } : null))
      .catch((err) => setError(err instanceof Error ? err.message : "It could not be changed."))
      .finally(() => setBusy(false));
  };
  const offered = agents.filter(({ id }) => id !== without);
  const project = offered.filter(({ inProject }) => inProject);
  const others = offered.filter(({ inProject }) => !inProject);
  const item = (agent: AssignableAgent) => (
    <DropdownMenuItem key={agent.id} onSelect={() => choose(agent.id)}>
      <Identicon seed={agent.apart ? agent.id : agentFaceSeed(agent.name, agent.id)} className="chg-assign-face" />
      {agent.name}
      {agent.apart ? <small>{agent.apart}</small> : null}
      {now.includes(agent.id) ? <Check className="chg-assign-now" aria-label="now" /> : null}
    </DropdownMenuItem>
  );
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="chg-person chg-assign" disabled={busy} aria-label={name ? `Change the ${role}: ${name}` : `Assign a ${role}`}>
            {children}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="chg-assign-menu">
          {project.map(item)}
          {project.length && others.length ? <DropdownMenuSeparator /> : null}
          {others.length ? <DropdownMenuLabel>Not in this project</DropdownMenuLabel> : null}
          {others.map(item)}
          {offered.length === 0 ? <DropdownMenuLabel>No agents can be reached now.</DropdownMenuLabel> : null}
          {chosen ? <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => choose(null)}>Let Lens find it again</DropdownMenuItem></> : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {error ? <span className="chg-sm chg-bad" role="alert">{error}</span> : null}
      {behind && (behind.agentId === null ? !chosen : now.includes(behind.agentId)) ? (
        <span className="chg-sm" role="alert">{behind.words} Choose again to repeat it.</span>
      ) : null}
    </>
  );
}
