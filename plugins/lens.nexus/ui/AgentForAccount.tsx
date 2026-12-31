import { Input } from "@lens/plugin";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { humanAgentName } from "@/lib/humanLabels";
import { Avatar } from "./components/NexusDirectory";
import type { NexusSnapshot } from "./store";
import type { NexusMember } from "./model";

export interface AgentElsewhere {
  agentId: string;
  name: string;
  /** The account it runs on now. */
  fromLabel: string;
  member: NexusMember | null;
}

const UNNAMED = humanAgentName("");
/** An agent nobody named carries its id as its name. That is never shown. */
const shownName = ({ agentId, name }: AgentElsewhere) => humanAgentName(name, agentId);

/** Chooses the agent that is to run on this account: every one of them, by name or by the account it is on. */
export function AgentForAccount({ agents, providerLabel, snapshot, choose, close }: {
  agents: readonly AgentElsewhere[];
  providerLabel: string;
  snapshot: NexusSnapshot;
  choose(agentId: string): void;
  close(): void;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const [wanted, setWanted] = useState("");
  const [at, setAt] = useState(0);
  const rows = useMemo(() => agents
    .map((agent) => ({ ...agent, shown: shownName(agent) }))
    .sort((a, b) => Number(a.shown === UNNAMED) - Number(b.shown === UNNAMED) || a.shown.localeCompare(b.shown)), [agents]);
  const words = wanted.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = rows.filter(({ shown, fromLabel }) => words.every((word) => `${shown} ${fromLabel}`.toLowerCase().includes(word)));
  const active = Math.min(at, found.length - 1);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!box.current?.parentElement?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [close]);
  useEffect(() => {
    box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [active, wanted]);

  return (
    <div
      ref={box}
      className="nx-pm-pop nx-pm-choose"
      data-align="left"
      role="dialog"
      aria-label="Give it an agent"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          // Only this list closes, not the sheet it stands in.
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (found.length) setAt((active + (event.key === "ArrowDown" ? 1 : -1) + found.length) % found.length);
        } else if (event.key === "Enter" && !event.nativeEvent.isComposing && found[active]) {
          event.preventDefault();
          choose(found[active].agentId);
        }
      }}
    >
      {rows.length ? (
        <>
          <label className="nx-pm-choose-find">
            <Search size={14} aria-hidden="true" />
            <Input bare
              autoFocus
              role="combobox"
              aria-expanded="true"
              aria-controls={`${id}-list`}
              aria-activedescendant={found[active] ? `${id}-${active}` : undefined}
              aria-label="Find an agent"
              placeholder="Find an agent"
              autoComplete="off"
              value={wanted}
              onChange={(event) => {
                setWanted(event.target.value);
                setAt(0);
              }}
            />
          </label>
          <div id={`${id}-list`} className="nx-pm-choose-list" role="listbox" aria-label="Agents">
            {found.map((agent, index) => (
              <button
                key={agent.agentId}
                id={`${id}-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                className="nx-pm-choose-row"
                title={agent.shown}
                onPointerMove={() => setAt(index)}
                onClick={() => choose(agent.agentId)}
              >
                <span className="nx-pm-face-chip" data-size="md">
                  {agent.member ? <Avatar m={agent.member} snapshot={snapshot} /> : agent.shown.slice(0, 1).toUpperCase()}
                </span>
                <span className="nx-pm-choose-words">
                  <span className="nx-pm-cut">{agent.shown}</span>
                  <small className="nx-pm-cut">On {agent.fromLabel}</small>
                </span>
              </button>
            ))}
          </div>
          {found.length ? null : <p className="nx-pm-pop-head" role="status">Nobody with that name.</p>}
        </>
      ) : (
        <p className="nx-pm-pop-head">{`Every ${providerLabel} agent is here already`}</p>
      )}
    </div>
  );
}
