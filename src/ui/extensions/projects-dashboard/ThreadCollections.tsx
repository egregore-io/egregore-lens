import { Blocks, BookOpen, Check, ChevronDown, CodeXml, LayoutGrid, Layers, GitFork, Quote, Ticket, X } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { Input } from "@/ui/design/primitives";
import { ThreadSourceArt } from "./ThreadSourceArt";

export const sources = {
  task: { name: "Tickets", Icon: Ticket },
  decision: { name: "Decisions", Icon: GitFork },
  page: { name: "Pages", Icon: BookOpen },
  file: { name: "Files", Icon: CodeXml },
  file_range: { name: "Quotes", Icon: Quote },
  file_mark: { name: "Reviews", Icon: LayoutGrid },
  element: { name: "Plugins", Icon: Blocks },
};
export type Source = keyof typeof sources;
type Collection = { kind: Source; activityAt: number; total: number; open: number };

export function threadCollections(entries: readonly { kind: Source; activityAt: number; state: string }[]) {
  const groups = new Map<Source, Collection>();
  for (const { kind, activityAt, state } of entries) {
    const item = groups.get(kind) ?? { kind, activityAt, total: 0, open: 0 };
    item.total++;
    if (state === "open") item.open++;
    item.activityAt = Math.max(item.activityAt, activityAt);
    groups.set(kind, item);
  }
  return [...groups.values()].sort((a,b) => b.activityAt - a.activityAt || a.kind.localeCompare(b.kind));
}

export function ThreadCollections({ groups, source, onSource, moreDecisions, compact }: {
  compact?: boolean;
  groups: Collection[];
  source: Source | null;
  onSource(value: Source | null): void;
  moreDecisions?: boolean;
}) {
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const shown = groups.filter(item => sources[item.kind].name.toLowerCase().includes(query.trim().toLowerCase()));
  const total = (item: Collection) => item.total.toLocaleString() + (item.kind === "decision" && moreDecisions ? "+" : "");
  function pick(kind: Source | null) {
    setPicking(false);
    onSource(kind);
  }
  if (!groups.length && !source) return null;
  const recent = groups.slice(0,3);
  const extra = source && !recent.some(item => item.kind === source);
  return <>
    {!compact && <div className="pc-collections" data-three={recent.length === 3 || undefined} aria-label="Recently active sources" role="group">
      {recent.map(item => (
        <button type="button" key={item.kind} aria-pressed={source === item.kind}
          aria-label={[sources[item.kind].name, item.open ? item.open + " open · " + total(item) + " total" : total(item) + " closed"].join(" ")}
          onClick={() => onSource(item.kind === source ? null : item.kind)}>
          <ThreadSourceArt kind={item.kind === "file_range" ? "range" : item.kind} />
          <strong>{sources[item.kind].name}</strong>
          <span>{item.open ? <><span>{item.open.toLocaleString()} open · </span>{total(item)} total</> : total(item) + " closed"}</span>
        </button>
      ))}
    </div>}
    <div className="pc-sources">
      {compact && <>
        <button type="button" aria-pressed={!source} onClick={() => onSource(null)}>All sources</button>
        {recent.map(({kind}) => <button type="button" key={kind} aria-pressed={source === kind}
          onClick={() => onSource(kind === source ? null : kind)}>{sources[kind].name}</button>)}
      </>}
      {(!compact || groups.length > 3 || extra) && <>
      <button type="button" aria-label={compact ? "More sources" : source ? sources[source].name : "All sources"} aria-haspopup="dialog" onClick={() => {
        setQuery("");
        setPicking(true);
      }}>
        {compact ? (source && extra ? sources[source].name : "More")
          : <><Layers />{source ? sources[source].name : "All sources"}{!source && <small>{groups.length}</small>}</>}
        <ChevronDown />
      </button>
      {!compact && source && <button type="button" aria-label="Clear source" onClick={() => onSource(null)}><X /></button>}
      </>}
      {picking && createPortal(<DialogFrame title="Sources" closeLabel="Close sources" closeOnOverlayMouseDown onClose={() => setPicking(false)}>
        <Input autoFocus aria-label="Find a source" placeholder="Find a source" type="search" value={query} onChange={event => setQuery(event.target.value)} />
        <div className="lens-dialog-rows pc-source-options">
          {!query.trim() && <button type="button" className="lens-dialog-row" onClick={() => pick(null)} aria-pressed={!source}><Layers />All sources{!source && <Check />}</button>}
          {shown.map(item => {
            const { Icon, name } = sources[item.kind];
            return <button type="button" className="lens-dialog-row" key={item.kind} aria-pressed={source === item.kind} onClick={() => pick(item.kind)}>
              <Icon />{name}<span>{total(item)}</span>{source === item.kind && <Check />}
            </button>;
          })}
          {!shown.length && <p role="status">No matching sources.</p>}
        </div>
      </DialogFrame>, document.body)}
    </div>
  </>;
}
