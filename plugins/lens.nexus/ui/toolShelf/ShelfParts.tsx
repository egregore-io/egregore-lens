// What the pages of MCPs and of Skills share: the search above the list, and who has a thing.
import { useState, type ReactNode } from "react";
import { Bot, Layers, Plus, Search, Tag, Users, X, type LucideIcon } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { OnOff, RowButton, RowGroup, RowTabs, SettingLine } from "@/ui/design/patterns/settingRows";
import { openProfile } from "../components/NexusDirectory";
import { visibleMembers } from "../model";
import type { NexusUi } from "../runtime";
import { fitsWords } from "./fitsWords";
import type { Agent, PlaceKind, Who } from "./whoHas";
import "./toolShelf.css";

export const PLACE_ICONS: Readonly<Record<PlaceKind, LucideIcon>> = { project: Layers, role: Tag, agent: Bot, group: Users };
const KINDS: Readonly<Record<PlaceKind, string>> = { project: "Project", role: "Role", agent: "Agent", group: "Group" };

export type Filter<T> = Readonly<{ id: string; label: string; fits: (item: T) => boolean }>;

export const agentOpener = (ui: NexusUi) => ({ agentId }: Agent) => {
  const member = visibleMembers(ui.store.getSnapshot().members).find((one) => one.agentId === agentId);
  if (member) openProfile(ui, member);
};

export const FindField = ({ find, query, onQuery }: { find: string; query: string; onQuery: (query: string) => void }) => (
  <label className="lens-page-find">
    <Search aria-hidden="true" />
    <input type="search" aria-label={find} placeholder={find} value={query} onChange={(event) => onQuery(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); onQuery(""); } }} />
  </label>
);

/** What a page shows, and its search. */
export function ShelfBar<T>({ find, query, onQuery, items, filters, shown, onShow, children }: {
  find: string;
  query: string;
  onQuery: (query: string) => void;
  /** Everything there is, to count what each filter shows. */
  items: readonly T[] | null;
  filters: readonly Filter<T>[];
  shown: string;
  onShow: (id: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="nx-shelf-bar">
      <RowTabs small label="Show" value={shown} items={filters.map(({ id, label, fits }) => ({ id, label, count: items?.filter(fits).length }))} onChange={onShow} />
      <FindField find={find} query={query} onQuery={onQuery} />
      {children}
    </div>
  );
}

/** Everyone first, then only what differs, and below it who has it now. */
export function WhoGroup({ title, who, busy, change, onAgent }: {
  title: string;
  who: Who;
  busy: boolean;
  change: (run: () => Promise<unknown>) => void;
  onAgent: (agent: Agent) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  if (who.fixed) return <RowGroup title={title} say={who.fixed} />;
  const { all, turnAll, only, has, others } = who;
  return (
    <RowGroup title={title} action={others.length ? <RowButton aria-haspopup="dialog" disabled={busy} onClick={() => setChoosing(true)}><Plus aria-hidden="true" />Somebody else</RowButton> : undefined}
      after={<>
        {has.length === 0 ? "No agent has it now." : <>{has.length === 1 ? "One agent has" : `${has.length} agents have`} it now: {has.map((agent, index) => (
          <span key={agent.agentId}>{index ? ", " : ""}<button type="button" className="nx-shelf-name" onClick={() => onAgent(agent)}>{agent.name}</button></span>
        ))}.</>} {turnAll || only.length ? who.counts : null}
      </>}>
      <SettingLine label="Everyone" hint={who.why ?? "All agents, also the ones you start later."}>
        <OnOff label="Everyone" value={all} disabled={busy || !turnAll} onChange={(on) => turnAll && change(() => turnAll(on))} />
      </SettingLine>
      {only.map((one) => {
        const Icon = PLACE_ICONS[one.place.kind];
        const { turn, drop } = one;
        return (
          <SettingLine key={one.id} label={one.place.kind === "role" ? `Role: ${one.place.name}` : one.place.name} hint={one.place.says} lead={<Icon />}>
            <OnOff label={one.place.name} value={one.on} disabled={busy || !turn} onChange={(on) => turn && change(() => turn(on))} />
            {drop ? <RowButton kind="icon" aria-label={`${one.place.name}: same as everyone`} title="Same as everyone" disabled={busy} onClick={() => change(drop)}><X aria-hidden="true" /></RowButton> : null}
          </SettingLine>
        );
      })}
      {choosing ? <ChooseSomebody title={all ? "Who should not have it?" : "Who should have it?"} others={others} onClose={() => setChoosing(false)}
        onChoose={(add) => { setChoosing(false); change(add); }} /> : null}
    </RowGroup>
  );
}

function ChooseSomebody({ title, others, onChoose, onClose }: { title: string; others: Who["others"]; onChoose: (add: () => Promise<unknown>) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const found = others.filter(({ place }) => !query.trim() || fitsWords(query.trim(), place.name, KINDS[place.kind]));
  return (
    <ModalDialog title={title} onClose={onClose} closeOnOverlayMouseDown panelClassName="nx-shelf-choose">
      <label className="lens-page-find">
        <Search aria-hidden="true" />
        <input type="search" autoFocus aria-label="Find a project, role or agent" placeholder="Find a project, role or agent" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="nx-shelf-choices">
        {found.map(({ id, place, add }) => {
          const Icon = PLACE_ICONS[place.kind];
          return <SettingLine key={id} label={place.name} hint={KINDS[place.kind]} lead={<Icon />} onOpen={() => onChoose(add)} />;
        })}
        {found.length ? null : <p className="lens-rows-none">Nobody by that name.</p>}
      </div>
    </ModalDialog>
  );
}
