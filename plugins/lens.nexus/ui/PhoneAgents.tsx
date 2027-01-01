import { useState, type ReactNode } from "react";
import { Plus, Search, SlidersHorizontal } from "lucide-react";
import { PhoneCut, PhoneFind, PhoneGroup, PhoneKey, PhonePicks, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { Identicon } from "@/ui/design/primitives";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhonePage } from "@/ui/workbench/frame/PhonePage";
import type { AgentRosterRowFact } from "./agentsPageModel";
import type { useAgentsPage } from "./useAgentsPage";

const ALL = "";
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** The agents on the phone: who waits first, then who works. */
export function PhoneAgents({ vm, line, nobody, says, before, start }: {
  vm: ReturnType<typeof useAgentsPage>;
  /** What the page says under its title. */
  line: ReactNode;
  /** Why there is nobody to show. */
  nobody: ReactNode;
  says(row: AgentRosterRowFact): string;
  before?: ReactNode;
  start?(): void;
}) {
  const { summary, query, selectedHarness, selectedMachine, rows } = vm;
  const [finds, setFinds] = useState(false);
  const [filter, setFilter] = useState<Element | null>(null);
  const leave = () => { setFinds(false); vm.setQuery(""); };
  const close = () => setFilter(null);
  usePhonePreview(finds, leave);
  usePhonePreview(filter !== null, close);
  const machines = [...new Set(rows.map(({ machine }) => machine))];
  const row = (agent: AgentRosterRowFact) => <PhoneRow key={agent.key} lead={<Identicon className="phone-agent-face" seed={agent.avatarSeed} />} title={agent.displayName}
    line={sentence(says(agent))} onPress={() => vm.setActiveAgentKey(agent.key)} />;
  return (
    <PhonePage title="Agents" art="nerve" line={line} main={start && <PhoneKey large label="New agent" onClick={start}><Plus /></PhoneKey>} signs={<>
      <PhoneSign bare label="Find an agent" lit={finds} onClick={() => setFinds(true)}><Search aria-hidden="true" /></PhoneSign>
      <PhoneSign bare label="Which agents" lit={!!(selectedHarness || selectedMachine)} aria-haspopup="dialog" onClick={event => setFilter(event.currentTarget)}><SlidersHorizontal aria-hidden="true" /></PhoneSign>
    </>}>
      <div data-testid="nexus-agents">
        {before}
        {finds && <PhoneFind label="Find an agent" value={query} onChange={vm.setQuery} onClose={leave} />}
        {nobody ?? (summary.searchResults ? <>
          {summary.searchResults.map(row)}
          {!summary.searchResults.length && <p className="lens-phone-none">Nobody found. Search looks at names, roles, programs, projects and what each is doing.</p>}
        </> : summary.listGroups.map(({ group, label, totalCount, visibleRows, foldedCount }) => <section key={group} aria-label={label}>
          <PhoneGroup title={label} count={totalCount} />
          {foldedCount > 0 ? <>
            {visibleRows.map(row)}
            <button type="button" className="lens-phone-all" onClick={() => vm.expandGroup(group)}>Show all {totalCount}</button>
          </> : <PhoneCut items={visibleRows} shown={group === "offline" ? 3 : visibleRows.length}>{row}</PhoneCut>}
        </section>))}
      </div>
      {filter && <PhoneSheet label="Which agents" from={filter} onClose={close}>
        <PhoneGroup title="Program" />
        <PhonePicks label="Program" value={selectedHarness ?? ALL} onChange={id => { vm.setSelectedHarness(id || null); close(); }}
          choices={[{ id: ALL, label: "All programs" }, ...summary.usedHarnesses.map(({ harness, name, agentCount }) => ({ id: harness, label: name, line: `${agentCount} ${agentCount === 1 ? "agent" : "agents"}` }))]} />
        {machines.length > 1 && <>
          <PhoneGroup title="Computer" />
          <PhonePicks label="Computer" value={selectedMachine ?? ALL} onChange={id => { vm.setSelectedMachine(id || null); close(); }}
            choices={[{ id: ALL, label: "All computers" }, ...machines.map(id => ({ id, label: id }))]} />
        </>}
        {selectedHarness && <button type="button" className="lens-phone-all" onClick={() => { close(); vm.setActiveHarnessSheet(selectedHarness); }}>More about this program</button>}
      </PhoneSheet>}
    </PhonePage>
  );
}
