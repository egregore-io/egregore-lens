import { Children, createContext, isValidElement, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronRight, GitCommitHorizontal } from "lucide-react";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { openReferenceOverlay, resolveProjectCommits, type AssistantMarkdownComponents, type ProjectCommit } from "@/ui/extensions/host";
import { CommitPreview } from "./CommitPreview";
import "./ProjectCommits.css";

// Only direct text and standalone inline IDs. Never descend into links,
// fenced examples, inline commands, headings, or a reference's own markup.
const HEX = /(?<![\w./#=\\-])[a-f\d]{7,40}(?![\w/\\-]|\.\w)/gi;
type Part = { content: ReactNode; id?: string; commit?: ProjectCommit };
type Inline = { children?: ReactNode; node?: { tagName?: string }; "data-block"?: unknown };
function partsOf(children: ReactNode) {
  const parts: Part[] = [];
  for (const child of Children.toArray(children)) {
    if (typeof child !== "string") {
      const element = isValidElement<Inline>(child) ? child : null;
      const text = element?.props.children;
      const code = element && (element.type === "code" || element.props.node?.tagName === "code")
        && !("data-block" in element.props);
      const id = code && typeof text === "string" && /^[a-f\d]{7,40}$/i.test(text) && !/^\d+$/.test(text) ? text : undefined;
      parts.push({ content: child, id });
      continue;
    }
    let offset = 0;
    for (const match of child.matchAll(HEX)) {
      const [id] = match;
      if (/^\d+$/.test(id)) continue;
      const index = match.index!;
      if (offset < index) parts.push({ content: child.slice(offset, index) });
      parts.push({ content: id, id });
      offset = index + id.length;
    }
    if (offset < child.length) parts.push({ content: child.slice(offset) });
  }
  return parts;
}

export function hasCommitReference(children: ReactNode) {
  return partsOf(children).some(part => part.id);
}

// Batch visible paragraphs once per render. A page change creates another
// index so late replies can never decorate a different project's document.
function createIndex(projectId: string) {
  const listeners = new Set<() => void>();
  const requested = new Set<string>();
  const pending: string[] = [];
  let scheduled = false;
  let rows = new Map<string, ProjectCommit>();
  async function flush() {
    const prefixes = pending.splice(0, 64);
    try {
      const resolved = await resolveProjectCommits(projectId, prefixes);
      if (!resolved.length) return;
      rows = new Map(rows);
      for (const row of resolved) rows.set(row.prefix, row);
      listeners.forEach(listener => listener());
    } catch {
      // An unavailable repository leaves the original Markdown intact.
      prefixes.forEach(id => requested.delete(id));
    } finally {
      if (pending.length) queueMicrotask(flush);
      else scheduled = false;
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => rows,
    register(parts: Part[]) {
      if (!projectId) return;
      for (const part of parts) {
        const id = part.id?.toLowerCase();
        if (!id || requested.has(id)) continue;
        requested.add(id);
        pending.push(id);
        if (!scheduled) {
          scheduled = true;
          queueMicrotask(flush);
        }
      }
    },
  };
}

type Index = ReturnType<typeof createIndex>;
type Selection = { rows: ProjectCommit[]; trigger: HTMLElement };
const Commits = createContext<{ index: Index; show: (selection: Selection) => void } | null>(null);

export function ProjectCommitScope({ projectId, source, children }: {
  projectId: string; source: string; children: ReactNode;
}) {
  const index = useMemo(() => createIndex(projectId), [projectId, source]);
  const [visit, setVisit] = useState<(Selection & { index: Index }) | null>(null);
  const context = useMemo(() => ({
    index,
    show: (selection: Selection) => {
      const first = selection.rows[0];
      if (
        first &&
        openReferenceOverlay({
          kind: "commit",
          target: { projectId, repo: first.repo, sha: first.oid },
          projectId,
          commits: selection.rows,
          from: selection.trigger,
        })
      ) {
        return;
      }
      setVisit({ ...selection, index });
    },
  }), [index, projectId]);
  return <Commits.Provider value={context}>
    <TooltipProvider>{children}</TooltipProvider>
    {visit?.index === index && <CommitPreview projectId={projectId} rows={visit.rows}
      trigger={visit.trigger} onClose={() => setVisit(null)} />}
  </Commits.Provider>;
}

function CommitChip({ commit, label }: { commit: ProjectCommit; label: string }) {
  const context = useContext(Commits)!;
  return <Tooltip label={<><strong>{commit.subject}</strong><br />{commit.repo} · {commit.date}</>}>
    <button type="button" aria-label={'Inspect commit ' + label} aria-haspopup="dialog" className="nerve-commit-chip"
      onClick={event => context.show({ rows: [commit], trigger: event.currentTarget })}>
      <GitCommitHorizontal size={16} aria-hidden /><span>{label}</span>
    </button>
  </Tooltip>;
}

type Milestone = { title: string; references: ReactNode[]; prose: ReactNode[] };

// Require separate clauses led by verified IDs. A comparison between two
// commits stays inline. Keep all text nodes in order for passage comments.
export function HistoryTimeline({ parts }: { parts: Part[] }) {
  const context = useContext(Commits)!;
  const lead: ReactNode[] = [];
  const rows: Milestone[] = [];
  const unique = new Map<string, ProjectCommit>();
  for (const [i, part] of parts.entries()) {
    let row = rows[rows.length - 1];
    if (part.commit) {
      const previous = parts[i - 1]?.content;
      if (!row || (typeof previous === "string" && /[;.!?\n]\s*$/.test(previous))) {
        row = { title: part.commit.subject.replace(/^[a-z]+(?:\([^)]+\))?!?:\s+/, ""), references: [], prose: [] };
        rows.push(row);
      }
      unique.set(part.commit.oid, part.commit);
      if (!row.prose.length) {
        row.references.push(part.content);
        continue;
      }
    }
    if (!row) lead.push(part.content);
    else if (!row.prose.length && parts[i + 1]?.commit && typeof part.content === "string"
      && /^\s*(?:and|or|,|&|\+)?\s*$/i.test(part.content)) {
      row.references.push(<span key={'join'+i} className="nerve-commit-join">{part.content}</span>);
    } else if (typeof part.content === "string") {
      // Visual clause breaks replace punctuation. Keep the original characters
      // in the DOM so source text and anchored review quotes stay intact.
      const text = part.content;
      const lead = !row.prose.length ? text.match(/^[,:]\s*/)?.[0] ?? "" : "";
      const end = (parts[i + 1]?.commit || i === parts.length - 1) ? text.match(/;\s*$/)?.[0] ?? "" : "";
      row.prose.push(<span key={i}>
        {lead && <span hidden>{lead}</span>}{text.slice(lead.length, text.length - end.length)}{end && <span hidden>{end}</span>}
      </span>);
    } else row.prose.push(part.content);
  }
  if (rows.length < 2 || unique.size < 2) return <>{parts.map(part => part.content)}</>;
  const commits = Array.from(unique.values());
  return <>{lead}<span className="nerve-commit-history" role="group" aria-label="Commit history">
    <span className="nerve-commit-heading"><button type="button" aria-haspopup="dialog"
      aria-label={commits.length + ' commits'} data-label={commits.length + ' commits'}
      onClick={event => context.show({ rows: commits, trigger: event.currentTarget })}>
      <ChevronRight size={16} aria-hidden />
    </button></span>
    {rows.map((row, index) => <span key={index} className="nerve-commit-step" role="group" aria-label={row.title}>
      <span className="nerve-commit-refs">{row.references}</span>
      <span className="nerve-commit-prose" data-title={row.title}>{row.prose}</span>
    </span>)}
  </span></>;
}

function ResolvedText({ parts, index, timeline }: { parts: Part[]; index: Index; timeline: boolean }) {
  const rows = useSyncExternalStore(index.subscribe, index.snapshot, index.snapshot);
  useEffect(() => index.register(parts), [index, parts]);
  const resolved = parts.map((part, i) => {
    const commit = part.id && rows.get(part.id.toLowerCase());
    if (!commit || !part.id) return part;
    return { ...part, commit, content: <CommitChip key={i} commit={commit} label={part.id} /> };
  });
  return timeline ? <HistoryTimeline parts={resolved} /> : <>{resolved.map(part => part.content)}</>;
}

export function CommitText({ children, timeline = true }: { children: ReactNode; timeline?: boolean }) {
  const context = useContext(Commits);
  const parts = useMemo(() => partsOf(children), [children]);
  return context && parts.some(part => part.id)
    ? <ResolvedText parts={parts} index={context.index} timeline={timeline} />
    : <>{children}</>;
}

export const commitMarkdownComponents: AssistantMarkdownComponents = {
  p({node: _node, children, ...props}) {
    return <p {...props}><CommitText>{children}</CommitText></p>;
  },
  li({node: _node, children, ...props}) {
    return <li data-streamdown="list-item" {...props}><CommitText>{children}</CommitText></li>;
  },
  td({node: _node, children, ...props}) {
    const match = typeof children === "string" && children.match(/^(exists|partial|missing|ready|done|pending|blocked|failed|open|closed)\b/i);
    return <td data-streamdown="table-cell" {...props}>{match
      ? <><span className="nr-state" data-value={match[1].toLowerCase()}>{match[1]}</span>
        <CommitText timeline={false}>{match.input?.slice(match[1].length)}</CommitText></>
      : <CommitText timeline={false}>{children}</CommitText>}</td>;
  },
};
