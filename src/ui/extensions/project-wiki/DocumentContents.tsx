import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft, ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, ClipboardCheck,
  Files, History, ListTree, PanelLeftClose, Search,
} from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns/frames";
import type { Chapter } from "./pageFormat/chapters";
import { AT_A_GLANCE_ID } from "./pageDocumentTypes";
import "./DocumentContents.css";

type Navigation = {
  entries: Chapter[];
  selected: Chapter;
  onSelect: (entry: Chapter) => void;
};
type ContentsProps = Navigation & {
  onSource?: () => void;
  onHistory?: () => void;
  visitedIds?: ReadonlySet<string>;
};

function adjacent(entries: Chapter[], selected: Chapter) {
  const pages = entries.filter((entry, i) => !i || entry.start !== entries[i - 1].start);
  const index = pages.findIndex(entry => entry.start === selected.start);
  return { before: pages[index - 1], after: pages[index + 1] };
}

export function DocumentContents({ entries, selected, onSelect, onSource, onHistory, visitedIds }: ContentsProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [query, setQuery] = useState("");
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState(new Set<string>());
  const field = useRef<HTMLInputElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const parents = useMemo(() => new Set(entries.map(e => e.parentId)), [entries]);
  const roots = entries.filter(e => !e.parentId && e.number);
  const position = entries.indexOf(selected);
  const before = entries[position - 1], after = entries[position + 1];

  useEffect(() => {
    if (!trigger) return;
    setQuery("");
    if (trigger.dataset.search) field.current?.focus();
  }, [trigger]);

  useEffect(() => {
    const byId = new Map(entries.map(e => [e.id, e]));
    const next = new Set<string>();
    let current: Chapter | undefined = selected;
    while (current) {
      next.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    setExpanded(next);
    const panel = rail.current;
    const active = panel?.querySelector<HTMLElement>("[aria-current]");
    if (!panel || !active) return;
    const rect = active.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
    if (rect.bottom > bounds.bottom) panel.scrollTop += rect.bottom - bounds.bottom;
    else if (rect.top < bounds.top) panel.scrollTop -= bounds.top - rect.top;
  }, [entries, selected]);

  function select(entry: Chapter) {
    setTrigger(null);
    onSelect(entry);
  }

  function headings(filter = "") {
    const hidden = new Set<string>();
    const match = filter.trim().toLowerCase();
    const rows = entries.filter(entry => {
      if (match) return (entry.number + " " + entry.title).toLowerCase().includes(match);
      if (!entry.parentId || (!hidden.has(entry.parentId) && expanded.has(entry.parentId))) return true;
      hidden.add(entry.id);
      return true;
    });
    if (!rows.length) return <p role="status">No matching heading</p>;
    return rows.map(entry => {
      const open = expanded.has(entry.id);
      // Keep attribution dates and cross-references in the full heading and search.
      const short = entry.label.replace(/\s+\((?:[^()]*\d{4}-\d{2}-\d{2}|C\d+\b[^()]*)\)$/, "");
      const isGlance = entry.id === AT_A_GLANCE_ID;
      const seen = Boolean(!isGlance && visitedIds?.has(entry.id) && entry.id !== selected.id);
      return <div key={entry.id} className="nerve-nav-row" hidden={hidden.has(entry.id)} data-child={Boolean(entry.parentId)}>
        <button type="button" className="nerve-nav-jump" title={entry.title}
          aria-current={entry.id === selected.id ? "location" : undefined} onClick={() => select(entry)}>
          {!isGlance && (
            <span className="nerve-nav-number" aria-hidden>{entry.number
              ? entry.number.padStart(2, "0") : <ClipboardCheck size={16} />}</span>
          )}
          <span>{match ? entry.label : short}</span>
          {seen && <Check size={13} aria-hidden className="nerve-nav-seen" />}
        </button>
        {parents.has(entry.id) && !match && <button type="button" aria-expanded={open}
          aria-label={entry.label + " subsections"} onClick={() => {
            const next = new Set(expanded);
            if (open) next.delete(entry.id);
            else next.add(entry.id);
            setExpanded(next);
          }}>
          {open ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
        </button>}
      </div>;
    });
  }

  return <nav className="nerve-contents" data-folded={collapsed} aria-label="Table of Contents">
    <div className="nerve-contents-wide" ref={rail}>
      <div className="nerve-nav-heading">
        <strong>Contents</strong>
        <button type="button" data-search="true" aria-label="Find a heading" title="Find a heading"
          onClick={e => setTrigger(e.currentTarget)}><Search size={16} aria-hidden /></button>
        <button type="button" aria-label="Hide contents" title="Hide contents"
          onClick={() => setCollapsed(true)}><PanelLeftClose size={16} aria-hidden /></button>
      </div>
      {headings()}
      {(onSource || onHistory) && <div className="nerve-nav-extra">
        {onSource && <button type="button" onClick={onSource}><Files size={16} aria-hidden />Source material</button>}
        {onHistory && <button type="button" onClick={onHistory}><History size={16} aria-hidden />Revision history</button>}
      </div>}
    </div>
    <div className="nerve-contents-bar">
      <button type="button" className="nerve-nav-open" aria-haspopup="dialog"
        onClick={e => setTrigger(e.currentTarget)}><ListTree size={17} aria-hidden />Contents<ChevronDown size={15} aria-hidden /></button>
      <button type="button" className="nerve-nav-unfold" onClick={() => setCollapsed(false)}>
        <ListTree size={17} aria-hidden />Show contents
      </button>
      <small>{selected.number ? selected.number.split(".")[0] + " of " + roots.length : selected.label}</small>
      <button type="button" aria-label="Previous section" disabled={!before} onClick={() => select(before)}><ChevronLeft size={17} aria-hidden /></button>
      <button type="button" aria-label="Next section" disabled={!after} onClick={() => select(after)}><ChevronRight size={17} aria-hidden /></button>
    </div>
    {trigger && createPortal(<DialogFrame title="Contents" returnFocusTo={trigger} closeOnOverlayMouseDown
      onClose={() => setTrigger(null)} overlayClassName="nerve-nav-overlay" panelClassName="nerve-nav-search" placement="top">
      <input type="search" placeholder="Find a heading" aria-label="Find a heading" className="lens-input" ref={field}
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className="nerve-nav-results">{headings(query)}</div>
    </DialogFrame>, document.body)}
  </nav>;
}

function ChapterPreview({ entry, onSelect }: Pick<Navigation, "onSelect"> & { entry: Chapter }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return <div className="nerve-chapter-preview">
    <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
      <span aria-hidden className="nerve-nav-number">{entry.number}</span>
      <span>{entry.label}</span>
      {open ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
    </button>
    <div id={panel} hidden={!open}>
      {entry.preview && <p>{entry.preview}</p>}
      <button type="button" aria-label={"Read section " + entry.label} onClick={() => onSelect(entry)}>
        Read section <ArrowRight size={15} aria-hidden />
      </button>
    </div>
  </div>;
}

export function ChapterIndex({ entries, selected, onSelect }: Navigation) {
  const children = entries.filter(entry => entry.parentId === selected.id && entry.start !== selected.start);
  if (!children.length) return null;
  return <nav aria-label={selected.label + " chapters"} className="nerve-chapter-index">
    {children.map(child => <ChapterPreview key={child.id} entry={child} onSelect={onSelect} />)}
  </nav>;
}

export function ChapterFooter({ entries, selected, onSelect }: Navigation) {
  const { before, after } = adjacent(entries, selected);
  return <nav className="nerve-chapter-links" aria-label="Chapter navigation">
    {before && <button type="button" aria-label={"Previous " + before.label} onClick={() => onSelect(before)}>
      <small>Previous</small><span><ArrowLeft size={16} aria-hidden/>{before.label}</span>
    </button>}
    {after && <button className="nerve-next" type="button" aria-label={"Next " + after.label} onClick={() => onSelect(after)}>
      <small>Next</small><span>{after.label}<ArrowRight size={16} aria-hidden/></span>
    </button>}
  </nav>;
}
