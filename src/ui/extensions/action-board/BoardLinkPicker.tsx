import { createContext, useRef, useState, type ReactNode } from "react";
import type { BoardLink } from "@/runtime/types/projects";
import { CircleDashed, FileText, PanelsTopLeft, X } from "lucide-react";
import { isOpen } from "./actionBoardColumns";
import type { ActionItem, CreateLink } from "./actionBoardModel";
import "./boardLinkPicker.css";

// The ticket page owns the single board_links read. Merge it with pre-revision 2
// associations at the folds, without asking the runtime per fold.
export const TicketLinks = createContext<{
  rows: BoardLink[];
  render(row: BoardLink): ReactNode;
} | null>(null);

export const ticketLinkNames = {
  relates_to: "Related", sub_task_of: "Parent", follow_up_of: "Follow-up of",
  duplicates: "Duplicates", supersedes: "Supersedes", regression_of: "Regression of", blocks: "Blocks",
};
export const documentKindNames = {
  rca: "RCA", brief: "Brief", spec: "Spec", plan: "Plan", report: "Report", receipt: "Receipt", research: "Research",
};
export const designKindNames = { design: "Design", mockup: "Mock-up" };
const extraLinkLabels: Record<string, string> = {
  parent_of: "Sub-task",
  blocked_by: "Blocked by",
  duplicated_by: "Duplicated by",
  superseded_by: "Superseded by",
  regressed_by: "Regressed by",
  has_follow_up: "Follow-up",
  causes: "Causes",
  caused_by: "Caused by",
  documented_by: "Document",
  approved_mockup: "Mock-up",
  implemented_in: "Implementation",
  decides: "Decision",
  evidenced_by: "Evidence",
  tested_by: "Test",
  commit: "Commit",
  branch: "Branch",
  worktree: "Worktree",
  pr: "Pull request",
  file: "File",
  folder: "Folder",
  document: "Document",
  doc: "Document",
  url: "Link",
};
const names = { ...ticketLinkNames, ...documentKindNames, ...designKindNames };
type Choice = keyof typeof names;

export function linkName(kind: string) {
  const clean = (kind ?? "").trim();
  if (!clean) return "Link";
  if (Object.prototype.hasOwnProperty.call(names, clean)) return names[clean as Choice];
  if (Object.prototype.hasOwnProperty.call(extraLinkLabels, clean)) return extraLinkLabels[clean]!;
  const words = clean.replace(/[_-]+/g, " ").trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "Link";
}

export function documentKind(name: unknown) {
  if (name === "mockup") return name;
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(documentKindNames, name) ? name as keyof typeof documentKindNames : undefined;
}

function safeReference(text: string) {
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return false;
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      return !url.username && !url.password;
    } catch { return false; }
  }
  return !/^[a-z]+:|^\/\//i.test(text) && /\/[^/]+$/.test(text) && !text.split("/").includes("..");
}

type Props = {
  items: readonly ActionItem[];
  scope: string;
  sources?: readonly string[];
  allowParent: boolean;
  links: readonly CreateLink[];
  onAdd(link: CreateLink): void | Promise<void>;
  onRemove?(link: CreateLink): void;
};

export function BoardLinkPicker({ items, scope, sources = [], allowParent, links, onAdd, onRemove }: Props) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Choice>("relates_to");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const parent = allowParent && !links.some(link => link.kind === "sub_task_of");
  const choice = !parent && kind === "sub_task_of" ? "relates_to" : kind;
  const q = query.trim();
  const matches = (str: string) => str.toLowerCase().includes(q.toLowerCase());
  const results: { label: string; link: CreateLink }[] = [];
  if (open && choice in ticketLinkNames) {
    for (const item of items) {
      if (choice === "sub_task_of" && ((item.egregoreProjectId || "") !== scope || item.parent_id || item.idea || !isOpen(item))) continue;
      const label = [item.ref, item.title].filter(Boolean).join(" · ");
      if (!matches(label) || links.some(l => l.kind === choice && l.toRef === item.id)) continue;
      results.push({ label, link: { kind: choice, toType: "item", toRef: item.id } });
      if (results.length === 12) break;
    }
  } else if (open) {
    const paths = new Set([q, ...sources, ...items.flatMap(item => [
      item.linkedFile, item.metadata.design, item.metadata.mockup, item.activeReview?.repro,
      ...(item.boardLinks ?? []).filter(row => row.state !== "pruned" && row.state !== "removed" &&
        ["document","file","url","mockup","doc"].includes(row.toType)).map(row => row.toRef),
    ])]);
    for (const path of paths) {
      if (typeof path !== "string" || !safeReference(path) || !matches(path) ||
          links.some(l => l.kind === "documented_by" && l.toRef === path)) continue;
      results.push({ label: path, link: { kind: "documented_by", toType: /^https?:/i.test(path) ? "url" : "document",
        toRef: path, metadata: { docKind: choice } } });
      if (results.length === 12) break;
    }
  }
  function toggle() {
    setOpen(!open);
    setQuery("");
    setError("");
  }
  async function add(link: CreateLink) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      await onAdd(link);
      toggle();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not add link.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return <div className="board-link-picker">
    <div className="board-link-row">{onRemove && <strong>Links</strong>}
      <button type="button" aria-expanded={open} disabled={busy} onClick={toggle}>
        {open ? "Cancel link" : "+ Add link"}
      </button>
    </div>
    {onRemove && links.length > 0 && <div className="board-link-tags">
      {links.map(link => {
        const name = link.metadata?.docKind ?? link.kind;
        const target = link.toType === "item" ? items.find(t => t.id === link.toRef) : undefined;
        const display = target?.ref || target?.title || link.toRef;
        const title = [linkName(name), display, "manual"].join(" · ");
        const Mark = target ? CircleDashed : name in designKindNames ? PanelsTopLeft : FileText;
        return <button type="button" key={JSON.stringify([link.kind, link.toRef])} data-kind={name}
          title={title} aria-label={"Remove " + title} onClick={() => onRemove(link)}>
          <Mark aria-hidden/>{linkName(name)} · {display.split("/").pop()}<X aria-hidden/>
        </button>;
      })}
    </div>}
    {open && <div className="board-link-find" onKeyDown={e => {
      if (e.key === "Escape") { e.preventDefault(); if (!busy) toggle(); }
    }}>
      <div className="board-link-row">
        <select aria-label="Link kind" disabled={busy} value={choice} onChange={e => {
          setKind(e.target.value as Choice);
          setError("");
          field.current?.focus();
        }}>
          {Object.entries({ Tickets: ticketLinkNames, Documents: documentKindNames, Designs: designKindNames }).map(([title, options]) =>
            <optgroup key={title} label={title}>
              {Object.entries(options).map(([key, label]) => key !== "sub_task_of" || parent
                ? <option value={key} key={key}>{label}</option> : null)}
            </optgroup>)}
        </select>
        <small>Manual link</small>
      </div>
      <input ref={field} autoFocus disabled={busy} value={query} maxLength={4096}
        aria-label="Find a link" placeholder="Search, or paste a path or a number"
        onChange={e => { setQuery(e.target.value); setError(""); }}
        onKeyDown={e => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (results.length === 1) void add(results[0].link);
        }} />
      <div className="board-link-results">
        {results.map(({ label, link }) => <button type="button" key={link.toRef} disabled={busy}
          onClick={() => void add(link)}>{label}</button>)}
        {!results.length && <small>No matches</small>}
      </div>
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}
