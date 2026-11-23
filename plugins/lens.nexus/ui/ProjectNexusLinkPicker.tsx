import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, MessageSquare, Plus, Users } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import { Identicon } from "./identicon";
import { isLivePresence, visibleMembers, type NexusMember, type NexusThread } from "./model";
import type { ProjectRuntimeLinkActions } from "./plugin-api";
import type { ProjectNexusUi } from "./ProjectNexusIntegration";
import {
  gatewaySourceProblem, NEXUS_AGENT_LINK_KIND, NEXUS_THREAD_LINK_KIND, refusalNotice, type Notice,
} from "./projectNexusLinkWrite";
import type { NexusSnapshot } from "./store";

type PickerProps = {
  actions: ProjectRuntimeLinkActions;
  linkedAgentIds: readonly string[];
  linkedThreadNames: readonly string[];
  pending: boolean;
  setPending(pending: boolean): void;
  setNotice(notice: Notice | null): void;
  snapshot: NexusSnapshot;
  ui: ProjectNexusUi;
};

type Choice = {
  targetId: string;
  label: string;
  linked: boolean;
} & (
  | { kind: typeof NEXUS_AGENT_LINK_KIND; member: NexusMember }
  | { kind: typeof NEXUS_THREAD_LINK_KIND; channel: NexusThread }
);

function pickerChoices({ snapshot, linkedAgentIds, linkedThreadNames }: PickerProps): Choice[] {
  const members = new Map<string, NexusMember>();
  const counts = new Map<string, number>();
  for (const member of visibleMembers(snapshot.members)) {
    const id = member.agentId;
    if (typeof id !== "string" || !id.trim() || members.has(id)) continue;
    members.set(id, member);
    counts.set(member.name, (counts.get(member.name) ?? 0) + 1);
  }
  const channels = new Map<string, NexusThread>();
  for (const channel of snapshot.threads) {
    if (typeof channel.name === "string" && channel.name.trim()) channels.set(channel.name, channel);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  const agents = new Set(linkedAgentIds);
  const threads = new Set(linkedThreadNames);
  return [
    ...[...members].sort(([, a], [, b]) => byName(a.name, b.name)).map(([targetId, member]): Choice => ({
      kind: NEXUS_AGENT_LINK_KIND, targetId, member, linked: agents.has(targetId),
      label: counts.get(member.name)! > 1 ? `${member.name} (${targetId})` : member.name,
    })),
    ...[...channels].sort(([a], [b]) => byName(a, b)).map(([targetId, channel]): Choice => ({
      kind: NEXUS_THREAD_LINK_KIND, targetId, channel, linked: threads.has(targetId), label: `#${targetId}`,
    })),
  ];
}

const triggerLabel = "Link an agent or channel";

export function ProjectNexusLinkPicker(props: PickerProps) {
  const { actions, pending, setPending, setNotice, snapshot, ui } = props;
  const [openedSource, setOpenedSource] = useState<string | null>(null);
  const { status } = snapshot;
  const source = status?.connected ? status.gatewayUrl : null;
  const sourceProblem = gatewaySourceProblem(source);
  const reason = !status ? "Checking the Nexus Gateway…"
    : !status.connected ? "Connect to a Nexus Gateway to link agents or channels."
    : sourceProblem ? `This Gateway address can't be saved as a link source: ${sourceProblem}.`
    : null;
  const open = openedSource !== null && openedSource === source && !reason;
  const reasonId = useId();

  useEffect(() => {
    if (!open) setOpenedSource(null);
  }, [open]);

  async function link(choice: Choice) {
    if (pending || choice.linked || !open) return;
    setOpenedSource(null);
    const current = ui.store.getSnapshot();
    const currentSource = current.status?.connected ? current.status.gatewayUrl : null;
    const problem = gatewaySourceProblem(currentSource);
    if (typeof currentSource !== "string" || problem) {
      setNotice({ tone: "alert", text: `This Gateway address can't be saved as a link source: ${problem ?? "Nexus is not connected"}.` });
      return;
    }
    if (currentSource !== openedSource) {
      setNotice({ tone: "alert", text: "The Gateway changed; nothing was saved." });
      return;
    }
    const agent = choice.kind === NEXUS_AGENT_LINK_KIND;
    const noun = agent ? "agent" : "channel";
    const item = agent
      ? visibleMembers(current.members).find(member => member.agentId === choice.targetId)
      : current.threads.find(channel => channel.name === choice.targetId);
    if (!item) {
      setNotice({ tone: "alert", text: `That ${noun} is no longer on this Gateway; nothing was saved.` });
      return;
    }
    setPending(true);
    setNotice(null);
    const label = agent ? item.name : `#${item.name}`;
    try {
      const result = await actions.add({
        kind: choice.kind, source: currentSource, targetId: choice.targetId, metadata: { label: item.name },
      });
      setNotice(result.status === "committed"
        ? { tone: "status", text: `Linked ${label}.` }
        : refusalNotice(result, "add", label, noun));
    } catch {
      setNotice({ tone: "alert", text: "Outcome unknown, not retried." });
    } finally {
      setPending(false);
    }
  }

  return (
    <Popover open={open} onOpenChange={next => setOpenedSource(next && !reason && !pending ? source ?? null : null)}>
      <span title={reason ?? triggerLabel}>
        <PopoverTrigger asChild>
          <Button size="icon-xs" variant="ghost"
            aria-label={triggerLabel} aria-describedby={reason ? reasonId : undefined}
            disabled={Boolean(reason)} aria-disabled={Boolean(reason) || pending} title={reason ?? triggerLabel}>
            <Plus className="nx-project-glyph" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        {reason && <span id={reasonId} className="nx-project-sr">{reason}</span>}
      </span>
      {open && (
        <PopoverContent align="end" collisionPadding={8} className="nx-project-picker" aria-label={triggerLabel}>
          <PickerList choices={pickerChoices(props)} onChoose={choice => void link(choice)} />
        </PopoverContent>
      )}
    </Popover>
  );
}

function choiceKey(choice: Choice) {
  return `${choice.kind}:${choice.targetId}`;
}

function PickerList({ choices, onChoose }: { choices: Choice[]; onChoose(choice: Choice): void }) {
  const listId = useId();
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const needle = query.trim().toLocaleLowerCase();
  const matches = choices.filter(choice => choice.label.toLocaleLowerCase().includes(needle));
  const enabled = matches.filter(choice => !choice.linked);
  const active = enabled.find(choice => choiceKey(choice) === activeKey) ?? (needle ? enabled[0] : undefined);
  const activeRef = useRef<HTMLButtonElement>(null);
  const activeId = active ? `${listId}-option-${matches.indexOf(active)}` : undefined;

  useEffect(() => { activeRef.current?.scrollIntoView?.({ block: "nearest" }); }, [activeId]);

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || !enabled.length) return;
    if (event.key === "Enter") {
      event.preventDefault();
      onChoose(active ?? enabled[0]!);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const index = active ? enabled.indexOf(active) : -1;
      const next = event.key === "ArrowDown" ? (index + 1) % enabled.length
        : index <= 0 ? enabled.length - 1 : index - 1;
      setActiveKey(choiceKey(enabled[next]!));
    }
  }

  return (
    <>
      <Input type="search" role="combobox" aria-label="Search agents and channels"
        placeholder="Search agents and channels" className="nx-project-picker-search"
        aria-autocomplete="list" aria-controls={listId} aria-expanded="true" aria-activedescendant={activeId}
        value={query} onChange={event => { setQuery(event.target.value); setActiveKey(null); }} onKeyDown={onKeyDown} />
      <div className="nx-project-picker-list" id={listId} role="listbox" aria-label="Agents and channels">
        {([NEXUS_AGENT_LINK_KIND, NEXUS_THREAD_LINK_KIND] as const).map(kind => {
          const group = kind === NEXUS_AGENT_LINK_KIND ? "Agents" : "Channels";
          const rows = matches.filter(choice => choice.kind === kind);
          if (rows.length === 0) return null;
          return (
            <div role="group" key={kind} aria-label={group} className="nx-project-picker-group">
              <div aria-hidden="true" className="nx-project-section-title">{group}</div>
              {rows.map(choice => {
                const isActive = choice === active;
                const description = choice.kind === NEXUS_AGENT_LINK_KIND ? choice.member.presence
                  : `${choice.channel.members.length} ${choice.channel.members.length === 1 ? "member" : "members"}`;
                return (
                  <button type="button" role="option" key={choice.targetId}
                    id={isActive ? activeId : undefined} ref={isActive ? activeRef : undefined}
                    aria-label={choice.label} aria-description={description} title={`${choice.label}, ${description}`}
                    className="nx-project-picker-option" data-active={isActive} aria-selected={choice.linked}
                    disabled={choice.linked} aria-disabled={choice.linked} tabIndex={-1}
                    onMouseDown={event => event.preventDefault()} onClick={() => onChoose(choice)}>
                    {choice.kind === NEXUS_AGENT_LINK_KIND
                      ? <Identicon name={choice.member.name} className="nx-project-avatar" />
                      : <MessageSquare aria-hidden="true" className="nx-project-glyph" />}
                    <span className="nx-project-link-name">
                      {choice.kind === NEXUS_THREAD_LINK_KIND ? choice.channel.name : choice.label}
                    </span>
                    {choice.kind === NEXUS_AGENT_LINK_KIND
                      ? <span className="nx-project-presence" data-state={isLivePresence(choice.member.presence) ? "online" : choice.member.presence} aria-hidden="true" />
                      : <span className="nx-project-member-count" aria-hidden="true"><Users className="nx-project-glyph" />{choice.channel.members.length}</span>}
                    {choice.linked && <Check className="nx-project-glyph" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          );
        })}
        {matches.length === 0 && <div className="nx-project-empty">No matches</div>}
      </div>
    </>
  );
}
