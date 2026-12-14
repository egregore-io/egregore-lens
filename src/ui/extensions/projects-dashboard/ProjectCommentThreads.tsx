// The project page's Threads tab (C40 "Hosts"): every open or closed comment
// thread on the project's current tasks, and the project's decisions that
// have threads. A row expands IN PLACE to its discussion (the same
// CommentThreads panel a task card's Discuss shows: read, reply, start a
// thread, send through the project's delivery), so replying never leaves the
// tab (Owner 2026-11-25). The task reference stays a separate link to the task.
import "./control-center-tabs.css";
import "./projectWorkspace.css";
import { HorizonPerson } from "./ProjectHorizon";
import { ChevronRight, ListChecks, MessagesSquare, Plus, Rocket, Search } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, Input } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  CommentThreads,
  TaskDiscussionMark,
  TaskDiscussionSummaries,
  useProjectCommentDelivery, useRuntimeCommentsPort,
  type CommentSubjectInput,
  type PersistedActionItem,
  PeekFor,
} from "@/ui/extensions/host";
import { fullTime, isoTime } from "./projectDecisions";

type ProjectThreads = NonNullable<ReturnType<typeof TaskDiscussionSummaries.useProject>["threads"]>;
export type CommentThreadRow = ProjectThreads[number] & { task: PersistedActionItem; activityAt: number };
export type ProjectDecisionThreads = ReturnType<typeof TaskDiscussionSummaries.useProjectDecisions>;
type DecisionThreadRow = NonNullable<ProjectDecisionThreads["rows"]>[number];

export function projectCommentThreadRows(threads: ProjectThreads, actions: readonly PersistedActionItem[]): CommentThreadRow[] {
  const tasks = new Map(actions.map(action => [action.id, action]));
  return threads.flatMap(thread => {
    const task = tasks.get(thread.taskId);
    return task ? [{ ...thread, task, activityAt: thread.latest?.createdAt ?? thread.createdAt }] : [];
  }).sort((a, b) => b.activityAt - a.activityAt || b.createdAt - a.createdAt || a.threadId.localeCompare(b.threadId));
}

/** Open threads of a project's discussed decisions, for the tab's count; null while unknown. */
export function openDecisionThreadCount(decisions: ProjectDecisionThreads): number | null {
  return decisions.rows ? decisions.rows.reduce((total, row) => total + row.openThreads, 0) : null;
}

const FILTERS = ["open", "closed", "all"] as const;

/** One row of the tab: a task's comment thread, or a decision with threads. */
type Entry =
  | { kind: "task"; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: CommentThreadRow }
  | { kind: "decision"; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: DecisionThreadRow };

function taskEntry(row: CommentThreadRow): Entry {
  return {
    kind: "task", key: `task\u0000${row.task.id}\u0000${row.threadId}`, ref: row.task.ref ?? "", title: row.task.title,
    state: row.state, activityAt: row.activityAt, row,
  };
}

function decisionEntry(row: DecisionThreadRow): Entry {
  return {
    kind: "decision", key: `decision\u0000${row.decisionId}`, ref: row.decisionRef ?? "", title: row.title ?? "Decision",
    state: row.openThreads > 0 ? "open" : "closed", activityAt: row.latest?.createdAt ?? 0, row,
  };
}

type DiscussionPort = NonNullable<ReturnType<typeof useRuntimeCommentsPort>>;
type Comment = Awaited<ReturnType<DiscussionPort["listEntries"]>>["entries"][number];

function authorMatches(author: Comment["author"] | undefined, name: string) {
  return (author?.kind === "agent" || author?.kind === "reply_door")
    && author.label.trim().toLocaleLowerCase() === name;
}

// Read older pages only for an explicit agent filter. Never search prose for identity.
async function participated(port: DiscussionPort, entry: Entry, project: string, name: string, live: () => boolean) {
  if (authorMatches(entry.row.latest?.author, name)) return true;
  const matches = (item: Comment) => authorMatches(item.author, name) || item.agentMentions?.some(
    ref => ref.projectId === project && ref.label.trim().toLocaleLowerCase() === name);
  const check = async (threadId: string, cursor?: number) => {
    while (live()) {
      const page = await port.listEntries(threadId, { olderThan: cursor, limit: 50 });
      if (page.threadId !== threadId) throw new Error("Thread changed");
      if (page.entries.some(matches)) return true;
      if (page.olderEntries === null) break;
      if (cursor !== undefined && page.olderEntries >= cursor) throw new Error("Stale comment cursor");
      cursor = page.olderEntries;
    }
    return false;
  };
  if (entry.kind === "task") return check(entry.row.threadId);
  let before: number | undefined;
  while (live()) {
    const page = await port.listThreads({ kind: "decision", projectId: project, decisionId: entry.row.decisionId },
      { olderThan: before, entryLimit: 10, threadLimit: 10 });
    for (const thread of page.threads) {
      if (thread.thread.projectId !== project) continue;
      if (thread.entries.some(matches)) return true;
      if (thread.olderEntries !== null && await check(thread.thread.id, thread.olderEntries)) return true;
    }
    if (page.olderThreads === null) break;
    if (before !== undefined && page.olderThreads >= before) throw new Error("Stale discussion cursor");
    before = page.olderThreads;
  }
  return false;
}

function useParticipants(project: string | null, agent: string, entries: Entry[]) {
  const port = useRuntimeCommentsPort();
  const [result, setResult] = useState<{ key: string; matches: Set<string>; incomplete: boolean }>();
  const key = JSON.stringify([project, agent, entries.map(e => [e.key, e.row.count, e.row.latest?.id])]);
  useEffect(() => {
    if (!agent || !project || !port) return;
    let live = true;
    const matches = new Set<string>();
    let incomplete = false;
    const queue = entries.values();
    async function worker() {
      for (const entry of queue) {
        if (!live) return;
        try {
          if (await participated(port!, entry, project!, agent.toLocaleLowerCase(), () => live)) matches.add(entry.key);
        } catch { incomplete = true; }
      }
    }
    void Promise.all([worker(), worker()]).then(() => {
      if (live) setResult({ key, matches, incomplete });
    });
    return () => { live = false; };
  }, [agent, project, port, key, entries]);
  if (!agent) return null;
  if (!port || !project) return { matches: new Set<string>(), incomplete: true };
  return result?.key === key ? result : undefined;
}

export function ProjectCommentThreads({ projectId, rows, unavailable, onRetry, decisions, onOpen, onLaunch, initialSearch = "", onTasks }: {
  initialSearch?: string;
  onTasks?(): void;
  onLaunch?(instruction: string): void;
  projectId: string | null;
  rows: readonly CommentThreadRow[] | null;
  unavailable: boolean;
  /** Read the project's task threads again after a failed read. */
  onRetry?: () => void;
  /** The project's decisions that have threads (absent: none are listed). */
  decisions?: ProjectDecisionThreads;
  /** The task reference's link: open the task, at that thread. */
  onOpen(taskId: string, commentThreadId: string): void;
}) {
  const baseId = useId();
  const [agent, setAgent] = useState(initialSearch.trim());
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("open");
  // The row opened at the click, by its task (and thread) or decision id: one at a time.
  const [expanded, setExpanded] = useState<string | null>(null);
  const decisionRows = decisions?.rows;
  const entries = useMemo(() => {
    const all = [...(rows ?? []).map(taskEntry), ...(decisionRows ?? []).map(decisionEntry)];
    return all.sort((a, b) => b.activityAt - a.activityAt || a.key.localeCompare(b.key));
  }, [rows, decisionRows]);
  const participants = useParticipants(projectId, agent, entries);
  const needle = query.trim().toLocaleLowerCase();
  const visible = entries.filter(entry => {
    if (agent && !participants?.matches.has(entry.key)) return false;
    if (filter !== "all" && entry.state !== filter) return false;
    const latest = entry.row.latest;
    return !needle || [entry.title, entry.ref, latest?.preview, latest?.author?.label]
      .some(text => text?.toLocaleLowerCase().includes(needle));
  });
  // A wide workspace starts with a reading pane. Narrow panes open on the list.
  // Persist a manual choice (including Close) across resorting and resizes.
  const gridRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [chosen, setChosen] = useState(false);
  useEffect(() => {
    const element = gridRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    // Match the container query that switches between list and split view.
    const observer = new ResizeObserver(() => setWide(getComputedStyle(element).getPropertyValue("--pc-thread-split").trim() === "1"));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const select = (key: string | null) => { setChosen(true); setExpanded(key); };
  const selected = chosen ? visible.find(item => item.key === expanded) : wide ? visible[0] : undefined;
  const tasksKnown = rows !== null && !unavailable;
  const decisionsKnown = decisionRows !== null && !decisions?.failed;
  const emptyText = filter === "all" ? "No comment threads." : `No ${filter} comment threads.`;

  return (
    <section className="lens-threads-tab pc-discussions" aria-label="Comment threads">
      {/* v27 C-010: a heading and one line on what the list holds. Page and
          file threads join when the comments backend aggregates them (held). */}
      <header className="lens-threads-head">
        <div><h2>Threads</h2><p>Ticket and decision discussions</p></div>
        {onTasks && <Button onClick={onTasks} title="Choose a ticket to discuss"><Plus size={16} /> New thread</Button>}
      </header>
      <div className="pc-thread-grid" ref={gridRef}>
      <div className="pc-thread-list">
      <div className="pc-thread-filters">
        {agent && <Button size="xs" variant="quiet" aria-label="Clear agent filter" onClick={() => setAgent("")}>
          {agent} ×
        </Button>}
        <label className="pc-find-thread"><Search size={16} aria-hidden="true" />
          <Input type="search" aria-label="Find threads" placeholder="Search threads"
            value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        <div className="lens-board-view-toggle-group u-row" role="group" aria-label="Filter comment threads">
          {FILTERS.map(value => (
            <button key={value} type="button" className="lens-board-view-btn"
              data-active={filter === value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {value[0].toUpperCase() + value.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {unavailable ? (
        <ReadProblem text={onRetry ? "Comment threads could not be read." : "Comment threads are unavailable."}
          retryLabel="Retry comment threads" onRetry={onRetry} />
      ) : rows === null ? (
        <p className="lens-projects-home-empty" role="status">Loading comment threads…</p>
      ) : null}
      {decisions?.failed ? (
        <ReadProblem text="Decision threads could not be read." retryLabel="Retry decision threads" onRetry={decisions.retry} />
      ) : decisionRows === null && tasksKnown ? (
        <p className="lens-projects-home-empty" role="status">Reading decision threads…</p>
      ) : null}
      {participants?.incomplete && <p role="status">Some discussions could not be checked.</p>}
      {participants === undefined ? <p role="status">Checking authors and mentions…</p> : visible.length ? (
        <ul className="lens-projects-decisions lens-project-action-rows" aria-label="Project comment threads">
          {visible.map(entry => (
            <ThreadRow
              key={entry.key}
              entry={entry}
              baseId={`${baseId}-${entries.indexOf(entry)}`}
              open={selected === entry}
              onToggle={() => select(selected === entry ? null : entry.key)}
              onOpen={onOpen}
            />
          ))}
        </ul>
      ) : tasksKnown && decisionsKnown ? (
        <div className="lens-projects-home-empty" role="status">{needle ? "No matching threads." : emptyText}
          {needle ? <Button size="xs" variant="quiet" onClick={() => setQuery("")}>Clear search</Button>
            : onTasks && <Button size="xs" variant="quiet" onClick={onTasks}>Choose a ticket to discuss</Button>}
        </div>
      ) : null}
      {decisions?.more ? (
        <p className="lens-projects-home-empty">Only the most recently discussed decisions are listed.</p>
      ) : null}
      </div>
      {selected && <SelectedThread key={selected.key} entry={selected} projectId={projectId}
        baseId={`${baseId}-${entries.indexOf(selected)}`} onLaunch={onLaunch}
        onClose={() => select(null)} onOpen={onOpen} entries={visible} onSelect={select} />}
      </div>
    </section>
  );
}

function SelectedThread({ entry, entries, projectId, baseId, onLaunch, onClose, onOpen, onSelect }: {
  entry: Entry; entries: Entry[]; projectId: string | null; baseId: string;
  onLaunch?(instruction: string): void; onClose(): void;
  onOpen(taskId: string, thread: string): void; onSelect(key: string): void;
}) {
  const latest = entry.row.latest;
  const label = [entry.ref, entry.title].filter(Boolean).join(" ");
  const related = entries.filter(item => item.kind === "task" && entry.kind === "task"
    && item.row.task.id === entry.row.task.id && item.key !== entry.key);
  const port = useRuntimeCommentsPort();
  const threadId = entry.kind === "task" ? entry.row.threadId : null;
  const [authors, setContributors] = useState<string[]>([]);
  useEffect(() => {
    if (!port || !threadId) return;
    let live = true;
    void port.listEntries(threadId, { limit: 50 }).then(page => {
      if (live && page.threadId === threadId) {
        setContributors([...new Set(page.entries.map(item => item.author.label).filter(Boolean))]);
      }
    }).catch(() => { if (live) setContributors([]); });
    return () => { live = false; };
  }, [port, threadId, latest?.createdAt]);
  const contributors = authors.length ? authors : latest?.author?.label ? [latest.author.label] : [];
  return <>
    <div id={baseId + "-panel"} onFocusCapture={() => onSelect(entry.key)} role="region" aria-labelledby={baseId + "-toggle"} className="pc-thread-detail">
      <Button variant="quiet" size="sm" onClick={onClose}>Close</Button>
      <small>{entry.ref}</small><h3>{entry.title}</h3>
      {entry.kind === "task"
        ? <TaskThreadPanel task={entry.row.task} threadId={entry.row.threadId} />
        : <DecisionThreadPanel row={entry.row} projectId={projectId} />}
    </div>
    <aside>
      <section><h3>Linked to</h3>
        {entry.kind === "task" ? (
          <button type="button" aria-label={`Open linked ticket ${label}`} onClick={() => onOpen(entry.row.task.id, entry.row.threadId)}>
            <ListChecks /><span>{entry.ref || "Ticket"}<small>{entry.title}</small></span><ChevronRight />
          </button>
        ) : <span>{label}</span>}
        {onLaunch && entry.state === "open" && (
          <button type="button" onClick={() => {
            const source = entry.kind === "task" ? `Ticket ${entry.row.task.id} · Thread ${entry.row.threadId}`
              : `Decision ${entry.row.decisionId}`;
            onLaunch([`Review ${label}`, source, latest?.preview && `Latest comment: ${latest.preview.slice(0, 500)}`].filter(Boolean).join("\n"));
          }}>
            <Rocket /><span>Launch agent<small>Use this discussion as context</small></span><ChevronRight />
          </button>
        )}
      </section>
      {related.length > 0 && <section><h3>Related threads</h3>
        {related.map(row => <button key={row.key} type="button" onClick={() => onSelect(row.key)}>
          <MessagesSquare /><span>{row.row.latest?.preview || row.title}<small>{row.ref} · {row.state}</small></span><ChevronRight />
        </button>)}
      </section>}
      {!!contributors.length && <section><h3>Contributors</h3>
        <div className="pc-thread-people">{contributors.map(author => <HorizonPerson key={author} name={author} />)}</div>
      </section>}
    </aside>
  </>;
}

function ReadProblem({ text, retryLabel, onRetry }: { text: string; retryLabel: string; onRetry?: () => void }) {
  return (
    <div className="u-row u-gap-2">
      <p className="lens-projects-home-empty" role="status">{text}</p>
      {onRetry ? <Button variant="ghost" size="xs" aria-label={retryLabel} onClick={onRetry}>Retry</Button> : null}
    </div>
  );
}

function ThreadRow({ entry, baseId, open, onToggle, onOpen }: {
  entry: Entry;
  baseId: string;
  open: boolean;
  onToggle(): void;
  onOpen(taskId: string, commentThreadId: string): void;
}) {
  const toggleId = `${baseId}-toggle`;
  const panelId = `${baseId}-panel`;
  const previewId = `${baseId}-preview`;
  const metaId = `${baseId}-meta`;
  const label = [entry.ref, entry.title].filter(Boolean).join(" ");
  const latest = entry.row.latest;
  const markSummary = entry.kind === "task"
    ? entry.row
    : { taskId: entry.row.decisionId, count: entry.row.count, state: entry.state, latest: entry.row.latest };
  return (
    <li className="lens-project-action-item" data-open={open ? "true" : undefined}>
      <div className="lens-project-action-row lens-projects-comment-row">
        <span className="lens-board-ref-column">
          {/* The ticket or decision number peeks on hover; its click is unchanged. */}
          {entry.kind === "task" && entry.ref ? (
            <PeekFor ticket={entry.ref}>
              <button type="button" className="lens-board-alias lens-projects-comment-ref"
                aria-label={`Open ${label}`}
                onClick={() => onOpen(entry.row.task.id, entry.row.threadId)}>
                <MessagesSquare size={15} /> {entry.ref} · Ticket
              </button>
            </PeekFor>
          ) : entry.ref ? (
            <PeekFor decision={entry.ref}><span>{entry.ref}</span></PeekFor>
          ) : <span>{entry.ref}</span>}
        </span>
        <button
          type="button"
          id={toggleId}
          className="lens-project-action-row-toggle"
          aria-label={label}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-describedby={[latest?.preview ? previewId : null, metaId].filter(Boolean).join(" ")}
          onClick={onToggle}
        >
          <span className="lens-projects-comment-text u-flex-1 u-min-w-0">
            <span className="lens-projects-comment-title u-truncate">{entry.title}</span>
            {latest?.preview ? (
              <span id={previewId} className="lens-projects-comment-preview u-truncate">{latest.author?.label && `${latest.author.label} · `}{latest.preview}</span>
            ) : null}
          </span>
        </button>
        <span id={metaId} className="u-row u-gap-2">
          <TaskDiscussionMark taskId={markSummary.taskId} summary={markSummary} />
          {entry.activityAt > 0 ? (
            <time className="lens-projects-decision-age" dateTime={isoTime(entry.activityAt)} title={fullTime(entry.activityAt)}>
              {formatRelativeTime(entry.activityAt)}
            </time>
          ) : null}
        </span>
      </div>
    </li>
  );
}

/** The task card's Discuss for this task, opened at the row's thread. */
function TaskThreadPanel({ task, threadId }: { task: PersistedActionItem; threadId: string }) {
  // Where this task's comments can be sent: its STORED project's linked
  // agents; the stored assignee preselects one only by its exact agent id.
  const delivery = useProjectCommentDelivery({
    projectId: task.egregoreProjectId || null,
    assigneeId: task.assignee?.id ?? null,
  });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "task", taskId: task.id, alias: task.ref ?? null, title: task.title }),
    [task.id, task.ref, task.title],
  );
  const tasks = useMemo(() => [{ id: task.id }], [task.id]);
  const initial = useMemo(() => ({ taskId: task.id, threadId }), [task.id, threadId]);
  return (
    <TaskDiscussionSummaries tasks={tasks} initialCommentThread={initial}>
      <CommentThreads subject={subject} presentation="conversation" label={`Comments on ${task.ref ?? task.title}`} delivery={delivery} />
    </TaskDiscussionSummaries>
  );
}

/** DecisionDiscussion's panel for this decision, in the project shown. */
function DecisionThreadPanel({ row, projectId }: { row: DecisionThreadRow; projectId: string | null }) {
  const delivery = useProjectCommentDelivery({ projectId });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId: row.decisionId, alias: row.decisionRef, title: row.title, projectId }),
    [row.decisionId, row.decisionRef, row.title, projectId],
  );
  return (
    <CommentThreads subject={subject} presentation="conversation" label={`Comments on ${row.decisionRef ?? "this decision"}`} delivery={delivery} />
  );
}
