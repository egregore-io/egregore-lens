// Collections groups project discussions by activity. Rows open in place,
// while linked work keeps its original project navigation and delivery.
import "./control-center-tabs.css";
import "./projectWorkspace.css";
import "./threadCollections.css";
import "./threadDeco.css";
import { isAbsolutePath } from "@/files/paths";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { sources, threadCollections, ThreadCollections, type Source } from "./ThreadCollections";
import { SurfaceThreadPanel } from "./SurfaceThreadPanel";
import { useDrawnByTheme } from "@/ui/theme-views/ThemeView";
import { ThreadsPlace, type ShownThread, type ThreadsParts } from "./ThreadsPlace";
import type { DecisionOrigin } from "./DecisionAnswerCard";
import { projectAuthor } from "./projectActivityDisplay";
import { HorizonPerson } from "./ProjectHorizon";
import { ChevronRight, MessagesSquare, Plus, Rocket, Search, SlidersHorizontal, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, Input, StatusRingGlyph } from "@/ui/design/primitives";
import { PageComing } from "@/ui/design/patterns/layout";
import { PhoneChips, PhoneGroup, PhoneMany, PhoneSegments } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { ticketStage } from "@/ui/features/references/chips/ticketStatus";
import { PhoneThreads } from "./PhoneThreads";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  CommentThreads,
  TaskDiscussionMark,
  TaskDiscussionSummaries,
  useProjectCommentDelivery, useRuntimeCommentsPort, useOperatorIdentity,
  type CommentSubjectInput,
  type PersistedActionItem,
  PeekFor, openFileInApp, opensWrittenTarget, openWrittenTarget,
} from "@/ui/extensions/host";
import { fullTime, isoTime } from "./projectDecisions";

type ProjectThreads = NonNullable<ReturnType<typeof TaskDiscussionSummaries.useProject>["threads"]>;
export type CommentThreadRow = ProjectThreads[number] & { task: PersistedActionItem; activityAt: number };
export type ProjectDecisionThreads = ReturnType<typeof TaskDiscussionSummaries.useProjectDecisions>;
type SurfaceThreads = ReturnType<typeof TaskDiscussionSummaries.useProjectSurfaces>;
type SurfaceRow = NonNullable<SurfaceThreads["rows"]>[number];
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

/** Decisions group threads. All other subjects retain the individual thread ID. */
type Entry =
  | { kind: "task"; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: CommentThreadRow }
  | { kind: "decision"; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: DecisionThreadRow }
  | { kind: SurfaceRow["source"]; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: SurfaceRow };

function surfaceEntry(row: SurfaceRow): Entry {
  return {
    kind: row.source, key: "surface:" + row.threadId, ref: row.alias, title: row.title,
    state: row.state, activityAt: row.latest?.createdAt ?? row.createdAt, row,
  };
}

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
  if (entry.kind !== "decision") return check(entry.row.threadId);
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

function useDecoConversation() {
  const scope = useThemeScopeProps();
  return scope["data-pc-design"] === "deco" && (scope["data-pc-layout"] ?? "conversation") === "conversation";
}

export function ProjectCommentThreads({ projectId, rows, unavailable, onRetry, decisions, surfaces, onOpenPage, onOpen, onLaunch, initialSearch = "", onTasks, projectName, onOpenDecision }: {
  projectName?: string;
  onOpenDecision?(ref: string): void;
  initialSearch?: string;
  onTasks?(): void;
  onOpenPage?(page: DecisionOrigin): void;
  onLaunch?(instruction: string): void;
  projectId: string | null;
  rows: readonly CommentThreadRow[] | null;
  unavailable: boolean;
  /** Read the project's task threads again after a failed read. */
  onRetry?: () => void;
  /** The project's decisions that have threads (absent: none are listed). */
  decisions?: ProjectDecisionThreads;
  surfaces?: SurfaceThreads;
  /** The task reference's link: open the task, at that thread. */
  onOpen(taskId: string, commentThreadId: string): void;
}) {
  const baseId = useId();
  const phone = usePhoneLayout();
  const deco = useDecoConversation();
  // Another layout that the person chose for this project stays theirs.
  const themed = useDrawnByTheme("threads") && deco;
  const operator = useOperatorIdentity({ projectId })?.name;
  const [agent, setAgent] = useState(initialSearch.trim());
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("open");
  // The row opened at the click, by its task (and thread) or decision id: one at a time.
  const [expanded, setExpanded] = useState<string | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [filters, setFilters] = useState(false);
  const [lastAuthor, setLastAuthor] = useState("");
  const [limit, setLimit] = useState(30);
  const decisionRows = decisions?.rows;
  const surfaceRows = surfaces?.rows;
  const entries = useMemo(() => {
    const all = [...(rows ?? []).map(taskEntry), ...(decisionRows ?? []).map(decisionEntry),
      ...(surfaceRows ?? []).filter(row => row.projectId === projectId).map(surfaceEntry)];
    return all.sort((a, b) => b.activityAt - a.activityAt || a.key.localeCompare(b.key));
  }, [rows, decisionRows, surfaceRows, projectId]);
  const groups = useMemo(() => threadCollections(entries), [entries]);
  const displayedAuthor = (item: Entry) => {
    const author = item.row.latest?.author;
    return projectAuthor(author?.label, author?.kind === "user", operator);
  };
  const names = [...new Set(entries.map(displayedAuthor).filter((name): name is string => !!name))].sort();
  const participants = useParticipants(projectId, agent, entries);
  const needle = query.trim().toLocaleLowerCase();
  const matching = entries.filter(entry => {
    if (source && entry.kind !== source) return false;
    if (lastAuthor && displayedAuthor(entry) !== lastAuthor) return false;
    if (agent && !participants?.matches.has(entry.key)) return false;

    const latest = entry.row.latest;
    return !needle || [entry.title, entry.ref, sources[entry.kind].name, latest?.preview, displayedAuthor(entry),
      "location" in entry.row ? entry.row.location : undefined]
      .some(text => text?.toLocaleLowerCase().includes(needle));
  });
  const visible = matching.filter(entry => filter === "all" || entry.state === filter);
  // Deco and Focus open the first conversation. Collections starts with the full table.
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
  const position = useRef(0);
  const select = (key: string | null) => {
    const panel = gridRef.current?.closest(".lens-projects-tab-panel");
    if (panel && key && !expanded) position.current = panel.scrollTop;
    setChosen(true);
    setExpanded(key);
    if (panel) requestAnimationFrame(() => {
      if (!key) panel.scrollTop = position.current;
      else {
        const threadGrid = gridRef.current;
        if (!threadGrid) return;
        const offset = threadGrid.getBoundingClientRect().top - panel.getBoundingClientRect().top;
        if (offset < 0) panel.scrollTop += offset;
        const row = threadGrid.querySelector<HTMLElement>(".pc-thread-list button[aria-controls][aria-expanded=true]");
        if (row?.offsetParent) row.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
  };
  function refilter() {
    setChosen(!deco);
    setExpanded(null);
    setLimit(30);
  }
  const selected = chosen ? visible.find(item => item.key === expanded) : !themed && (wide || deco) ? visible[0] : undefined;
  const tasksKnown = rows !== null && !unavailable;
  const decisionsKnown = decisionRows !== null && !decisions?.failed;
  const emptyText = filter === "all" ? "No comment threads." : `No ${filter} comment threads.`;

  const displayLimit = selected ? Math.max(limit, visible.indexOf(selected) + 1) : limit;
  const ready = tasksKnown && decisionsKnown && surfaceRows !== null && !surfaces?.failed;
  const open = groups.reduce((total, group) => total + group.open, 0);
  const count = ready
    ? open.toLocaleString() + (decisions?.more ? "+" : "") + (deco && open === 1 && !decisions?.more ? " open discussion" : " open discussions")
    : "Project discussions";
  const parts: ThreadsParts = {
    New: onTasks && <Button onClick={onTasks} title="Choose a ticket to discuss"><Plus size={16} /> New thread</Button>,
    Sources: <ThreadCollections compact={deco} groups={groups} source={source} moreDecisions={decisions?.more} onSource={value => {
    refilter(); setSource(value); setFilter(value ? "all" : "open");
  }} />,
    Status: <div className="pc-thread-status" role="group" aria-label="Filter comment threads">
    {FILTERS.map(value => {
      const label = value[0].toUpperCase() + value.slice(1);
      return <button key={value} type="button" aria-label={label} aria-pressed={filter === value}
        onClick={() => { refilter(); setFilter(value); }}>
        {label}<small>{matching.filter(row => value === "all" || row.state === value).length.toLocaleString()}</small>
      </button>;
    })}
  </div>,
    Find: <label className="pc-find-thread"><Search size={16} aria-hidden="true" />
      <Input type="search" aria-label="Find threads" placeholder="Search threads"
        value={query} onChange={event => { refilter(); setQuery(event.target.value); }} />
    </label>,
    Narrow: <button type="button" aria-label="Filters" className="pc-thread-filter-toggle" aria-expanded={filters}
      onClick={() => setFilters(!filters)}><SlidersHorizontal size={16}/>{!deco && " Filters"}</button>,
    Authors: (filters || agent || lastAuthor) && <div className="pc-thread-authors">
    {agent && <Button size="xs" variant="quiet" aria-label="Clear agent filter" onClick={() => { refilter(); setAgent(""); }}>
      {agent} <X size={14}/>
    </Button>}
    {filters && <select aria-label="Latest author" value={lastAuthor} onChange={e => { refilter(); setLastAuthor(e.target.value); }}>
      <option value="">Latest author</option>
      {names.map(name => <option key={name}>{name}</option>)}
    </select>}
    {lastAuthor && <Button size="xs" variant="quiet" aria-label="Clear latest author" onClick={() => { refilter(); setLastAuthor(""); }}>
      {lastAuthor} <X size={14}/>
    </Button>}
  </div>,
    Problems: <>
      {surfaces?.failed ? <ReadProblem text="File and review threads could not be read."
        retryLabel="Retry file and review threads" onRetry={surfaces.retry} /> : surfaceRows === null ?
        <p role="status">Reading file and review threads…</p> : null}
      {unavailable ? (
        <ReadProblem text={onRetry ? "Comment threads could not be read." : "Comment threads are unavailable."}
          retryLabel="Retry comment threads" onRetry={onRetry} />
      ) : rows === null ? (
        <PageComing shape="rows" label="Loading comment threads…" />
      ) : null}
      {decisions?.failed ? (
        <ReadProblem text="Decision threads could not be read." retryLabel="Retry decision threads" onRetry={decisions.retry} />
      ) : decisionRows === null && tasksKnown ? (
        <p className="lens-projects-home-empty" role="status">Reading decision threads…</p>
      ) : null}
      {participants?.incomplete && <p role="status">Some discussions could not be checked.</p>}
    </>,
    Nothing: participants === undefined ? <p role="status">Checking authors and mentions…</p> : visible.length || !ready ? null : <div className="lens-projects-home-empty" role="status">{needle ? "No matching threads." : emptyText}
      {needle ? <Button size="xs" variant="quiet" onClick={() => setQuery("")}>Clear search</Button>
        : onTasks && <Button size="xs" variant="quiet" onClick={onTasks}>Choose a ticket to discuss</Button>}
    </div>,
    More: <>
      {visible.length > displayLimit && <button type="button" className="pc-more-threads"
        onClick={() => setLimit(displayLimit + 30)}>Show more · {visible.length - displayLimit} remaining</button>}
      {decisions?.more ? (
        <p className="lens-projects-home-empty">Only the most recently discussed decisions are listed.</p>
      ) : null}
    </>,
    Reading: selected && <SelectedThread onOpenDecision={onOpenDecision} operator={operator} key={selected.key} entry={selected} projectId={projectId}
    baseId={`${baseId}-${visible.indexOf(selected)}`} onLaunch={onLaunch}
    onClose={() => select(null)} onOpenPage={onOpenPage} onOpen={onOpen} entries={visible} onSelect={select} />,
  };
  if (phone) {
    const reading = chosen ? visible.find(item => item.key === expanded) : undefined;
    return <PhoneThreads query={query} onQuery={setQuery} narrowed={Boolean(source || lastAuthor || agent || filter !== "open")}
      choices={<>
        <PhoneGroup title="Show" />
        <PhoneSegments<typeof filter> label="Show" value={filter} choices={FILTERS.map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) }))} onChange={setFilter} />
        <PhoneGroup title="About" />
        <PhoneChips label="About" value={source ?? "any"} onChange={id => setSource(id === "any" ? null : id as Source)}
          choices={[{ id: "any", label: "Everything" }, ...groups.map(group => ({ id: group.kind as string, label: sources[group.kind].name }))]} />
        {names.length > 1 && <>
          <PhoneGroup title="Who wrote last" />
          <PhoneMany label="Who wrote last" chosen={new Set(lastAuthor ? [lastAuthor] : [])} choices={names.map(id => ({ id, label: id }))} onToggle={name => setLastAuthor(lastAuthor === name ? "" : name)} />
        </>}
        {agent && <button type="button" className="lens-phone-all" onClick={() => setAgent("")}>Not only {agent}</button>}
      </>}
      problems={parts.Problems} nothing={!visible.length && ready && (needle ? "No thread like that." : emptyText)}
      threads={visible.map(entry => ({
        key: entry.key, title: entry.title, at: entry.activityAt > 0 ? formatRelativeTime(entry.activityAt) : "",
        line: [entry.ref || sources[entry.kind].name, `${entry.row.count} ${entry.row.count === 1 ? "comment" : "comments"}`, entry.state === "closed" && "closed"].filter(Boolean).join(", "),
        mark: entry.kind === "task" ? <StatusRingGlyph stage={ticketStage(entry.row.task)} /> : <SourceMark kind={entry.kind} />,
        // A ticket's own page holds the thread; the others are read in a sheet.
        open: () => entry.kind === "task" ? onOpen(entry.row.task.id, entry.row.threadId) : select(entry.key),
      }))}
      reading={reading && { title: reading.title, close: () => select(null), body: <SelectedThread onOpenDecision={onOpenDecision} operator={operator} key={reading.key} entry={reading} projectId={projectId}
        baseId={`${baseId}-reading`} onLaunch={onLaunch} onClose={() => select(null)} onOpenPage={onOpenPage} onOpen={onOpen} entries={visible} onSelect={select} /> }} />;
  }
  const controls = <>
      <div className="pc-thread-filters">
        {(!deco || filters || filter !== (source ? "all" : "open")) && parts.Status}
        {parts.Find}
        {parts.Narrow}
      </div>
      {parts.Authors}
  </>;
  const lens = <section className="lens-threads-tab pc-discussions" data-reading={!!selected} aria-label="Comment threads">
      <header className="lens-threads-head">
        <div><h2>Threads</h2><p>{count}{deco && projectName && " · " + projectName}</p></div>
        {parts.New}
      </header>
      {parts.Sources}
      {!deco && controls}
      <div className="pc-thread-grid" ref={gridRef}>
      <div className="pc-thread-list">
      {deco && controls}
      {parts.Problems}
      {participants === undefined || !visible.length ? parts.Nothing : (
        <>
        <div className="pc-discussion-columns" aria-hidden="true">
          <span>Source</span><span>Discussion</span><span>Last reply</span><span>Comments</span><span>Updated</span>
        </div>
        <ul className="pc-discussion-rows" aria-label="Project comment threads">
          {visible.slice(0, displayLimit).map((entry, index) => (
            <ThreadRow
              key={entry.key}
              operator={operator}
              entry={entry}
              baseId={`${baseId}-${index}`}
              open={selected === entry}
              onToggle={() => select(selected === entry ? null : entry.key)}
              onOpen={onOpen}
            />
          ))}
        </ul>
        {visible.length > displayLimit && <button type="button" className="pc-more-threads"
          onClick={() => setLimit(displayLimit + 30)}>Show more · {visible.length - displayLimit} remaining</button>}
        </>
      )}
      {decisions?.more ? (
        <p className="lens-projects-home-empty">Only the most recently discussed decisions are listed.</p>
      ) : null}
      </div>
      {parts.Reading}
      </div>
    </section>;
  if (!themed) return lens;
  const shown = (entry: Entry, index: number): ShownThread => {
    const latest = entry.row.latest;
    return {
      key: entry.key, id: `${baseId}-${index}-toggle`, kind: entry.kind, title: entry.title, ref: entry.ref, says: latest?.preview ?? "", source: sources[entry.kind].name,
      by: displayedAuthor(entry) ?? null, count: entry.row.count, closed: entry.state === "closed", age: entry.activityAt > 0 ? formatRelativeTime(entry.activityAt) : "",
    };
  };
  return <ThreadsPlace parts={parts} reading={selected ? { ...shown(selected, visible.indexOf(selected)), close: () => select(null) } : null} given={{
    count, project: projectName ?? null, open: select,
    threads: participants === undefined ? [] : visible.slice(0, displayLimit).map(shown),
  }}>{lens}</ThreadsPlace>;
}

function SelectedThread({ onOpenDecision, operator, entry, entries, projectId, baseId, onLaunch, onClose, onOpenPage, onOpen, onSelect }: {
  onOpenDecision?(ref: string): void;
  operator?: string;
  entry: Entry; entries: Entry[]; projectId: string | null; baseId: string;
  onOpenPage?(page: DecisionOrigin): void;
  onLaunch?(instruction: string): void; onClose(): void;
  onOpen(taskId: string, thread: string): void; onSelect(key: string): void;
}) {
  const latest = entry.row.latest;
  const label = [entry.ref, entry.title].filter(Boolean).join(" ");
  // Only a classified project page may take the Nerve Center route.
  // A captured range carries no authority to open the referenced path.
  const path = "path" in entry.row && entry.kind !== "file_range" ? entry.row.path : "";
  const page = entry.kind === "page" && path.match(/[\\/](plans|docs|reports)[\\/]([^\\/]+)\.md$/);
  const openLinked = () => {
    if (page && onOpenPage) onOpenPage({ kind: page[1], slug: page[2], title: entry.title });
    else openFileInApp(path);
  };
  const related = entries.filter(item => item.kind === "task" && entry.kind === "task"
    && item.row.task.id === entry.row.task.id && item.key !== entry.key);
  const port = useRuntimeCommentsPort();
  const LinkedIcon = sources[entry.kind].Icon;
  const deco = useDecoConversation();
  const [details, setDetails] = useState(false);
  // A link that nothing here opens gets no button.
  const link = "link" in entry.row ? entry.row.link : undefined;
  const openElement = link && opensWrittenTarget(link) ? () => void openWrittenTarget(link) : undefined;
  const viewSource = entry.kind === "task" ? () => onOpen(entry.row.task.id, entry.row.threadId)
    : entry.kind === "decision" && entry.ref && onOpenDecision ? () => onOpenDecision(entry.ref)
    : isAbsolutePath(path) ? openLinked : openElement;
  const threadId = entry.kind === "decision" ? null : entry.row.threadId;
  const [authors, setContributors] = useState<Comment["author"][]>([]);
  useEffect(() => {
    if (!port || !threadId) return;
    let live = true;
    void port.listEntries(threadId, { limit: 50 }).then(page => {
      if (live && page.threadId === threadId) {
        setContributors(page.entries.map(item => item.author));
      }
    }).catch(() => { if (live) setContributors([]); });
    return () => { live = false; };
  }, [port, threadId, latest?.createdAt]);
  const localAuthorLabel = (stored: string) => projectAuthor(stored, true, operator);
  const participants = authors.length ? authors : latest?.author ? [latest.author] : [];
  const contributors = [...new Set(participants.map(author =>
    projectAuthor(author.label, author.kind === "user", operator)).filter(Boolean))];
  const sidebar = (
    <aside>
      <section><h3>Linked to</h3>
        {entry.kind === "task" ? (
          <button type="button" aria-label={`Open linked ticket ${label}`} onClick={() => onOpen(entry.row.task.id, entry.row.threadId)}>
            <LinkedIcon aria-hidden="true" /><span>{entry.ref || "Ticket"}<small>{entry.title}</small></span><ChevronRight />
          </button>
        ) : isAbsolutePath(path) || openElement ? (
          <button type="button" onClick={openElement ?? openLinked}><LinkedIcon aria-hidden="true" /><span>{entry.title}</span><ChevronRight /></button>
        ) : <span>{label}</span>}
        {onLaunch && entry.state === "open" && (
          <button type="button" onClick={() => {
            const source = entry.kind === "task" ? `Ticket ${entry.row.task.id} · Thread ${entry.row.threadId}`
              : entry.kind === "decision" ? `Decision ${entry.row.decisionId}`
              : [sources[entry.kind].name, entry.row.alias, entry.row.location || entry.row.link].filter(Boolean).join(" · ");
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
  );
  return <>
    <div id={baseId + "-panel"} onFocusCapture={() => onSelect(entry.key)} role="region" aria-labelledby={baseId + "-toggle"} className="pc-thread-detail">
      {deco ? <div className="pc-deco-readhead" data-source={entry.kind}>
        <div><MessagesSquare size={16} />{sources[entry.kind].name}{entry.state === "closed" && " · Closed"}</div>
        <h3>{entry.title}</h3>
        <div>
          {viewSource && <button type="button" onClick={viewSource}>View source <ChevronRight size={15} /></button>}
          <button type="button" aria-expanded={details} onClick={() => setDetails(!details)}>Details</button>
          <button type="button" onClick={onClose}>Close</button>
        </div>
      </div> : <>
      <Button variant="quiet" size="sm" onClick={onClose}>Close</Button>
      <small>{entry.ref} · {entry.state === "open" ? "Open" : "Closed"}</small><h3>{entry.title}</h3>
      </>}
      {deco && details && sidebar}
      {"location" in entry.row && entry.row.location && <p className="pc-thread-location">{entry.row.location}</p>}
      {entry.kind === "task"
        ? <TaskThreadPanel localAuthorLabel={localAuthorLabel} task={entry.row.task} threadId={entry.row.threadId} />
        : entry.kind === "decision"
          ? <DecisionThreadPanel localAuthorLabel={localAuthorLabel} row={entry.row} projectId={projectId} />
          : <SurfaceThreadPanel localAuthorLabel={localAuthorLabel} row={entry.row} />}
    </div>
    {!deco && sidebar}
  </>;
}

function SourceMark({ kind }: { kind: Source }) {
  const { Icon } = sources[kind];
  return <Icon aria-hidden="true" size={20} />;
}

function ReadProblem({ text, retryLabel, onRetry }: { text: string; retryLabel: string; onRetry?: () => void }) {
  return (
    <div className="u-row u-gap-2">
      <p className="lens-projects-home-empty" role="status">{text}</p>
      {onRetry ? <Button variant="ghost" size="xs" aria-label={retryLabel} onClick={onRetry}>Retry</Button> : null}
    </div>
  );
}

function ThreadRow({ operator, entry, baseId, open, onToggle, onOpen }: {
  operator?: string;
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
  const by = projectAuthor(latest?.author?.label, latest?.author?.kind === "user", operator);
  const { Icon, name } = sources[entry.kind];
  const markSummary = entry.kind === "task" ? entry.row
    : { taskId: entry.key, count: entry.row.count, state: entry.state, latest: entry.row.latest };
  const context = "location" in entry.row ? entry.row.location : null;
  const deco = useDecoConversation();
  if (deco) return (
    <li className="pc-deco-message">
      <button type="button" id={toggleId} aria-label={label} aria-expanded={open}
        aria-controls={open ? panelId : undefined} aria-describedby={metaId} onClick={onToggle}>
        <span className="pc-thread-people">
          {by && <HorizonPerson name={by} />}
          {entry.activityAt > 0 && <time dateTime={isoTime(entry.activityAt)} title={fullTime(entry.activityAt)}>
            {formatRelativeTime(entry.activityAt)}
          </time>}
        </span>
        <strong>{entry.title}</strong>
        <small id={metaId}>{name} · {entry.row.count} {entry.row.count === 1 ? "comment" : "comments"}{entry.state === "closed" && " · Closed"}</small>
      </button>
    </li>
  );
  const sourceLabel = <><Icon size={16} aria-hidden="true" />{entry.ref || name}</>;
  return (
    <li className="pc-discussion-row" data-open={open} data-source={entry.kind}>
      <span className="pc-discussion-ref" title={name}>
        {entry.kind === "task" && entry.ref ? (
          <PeekFor ticket={entry.ref}>
            <button type="button" aria-label={`Open ${label}`} onClick={() => onOpen(entry.row.task.id, entry.row.threadId)}>
              {sourceLabel}
            </button>
          </PeekFor>
        ) : entry.kind === "decision" && entry.ref ? (
          <PeekFor decision={entry.ref}><span>{sourceLabel}</span></PeekFor>
        ) : <span>{sourceLabel}</span>}
      </span>
      <button type="button" id={toggleId} className="pc-discussion-toggle" aria-label={label}
        aria-expanded={open} aria-controls={open ? panelId : undefined}
        aria-describedby={[latest?.preview || context ? previewId : null, metaId].filter(Boolean).join(" ")}
        onClick={onToggle}>
        <strong className="lens-projects-comment-title">{entry.title}</strong>
        {(latest?.preview || context) && <span className="lens-projects-comment-preview" id={previewId}>{[context, latest?.preview].filter(Boolean).join(" · ")}</span>}
      </button>
      <span className="pc-thread-people">{by && <HorizonPerson name={by} />}</span>
      <span id={metaId}><TaskDiscussionMark taskId={markSummary.taskId} summary={markSummary} /></span>
      {entry.activityAt > 0 && <time dateTime={isoTime(entry.activityAt)} title={fullTime(entry.activityAt)}>
        {formatRelativeTime(entry.activityAt)}
      </time>}
      <ChevronRight size={16} aria-hidden="true" />
    </li>
  );
}

/** The task card's Discuss for this task, opened at the row's thread. */
function TaskThreadPanel({ task, threadId, localAuthorLabel }: {
  task: PersistedActionItem; threadId: string; localAuthorLabel(stored: string): string | undefined;
}) {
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
      <CommentThreads subject={subject} presentation="conversation" localAuthorLabel={localAuthorLabel}
        label={`Comments on ${task.ref ?? task.title}`} delivery={delivery} />
    </TaskDiscussionSummaries>
  );
}

/** DecisionDiscussion's panel for this decision, in the project shown. */
function DecisionThreadPanel({ row, projectId, localAuthorLabel }: {
  row: DecisionThreadRow; projectId: string | null; localAuthorLabel(stored: string): string | undefined;
}) {
  const delivery = useProjectCommentDelivery({ projectId });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId: row.decisionId, alias: row.decisionRef, title: row.title, projectId }),
    [row.decisionId, row.decisionRef, row.title, projectId],
  );
  return (
    <CommentThreads subject={subject} presentation="conversation" localAuthorLabel={localAuthorLabel}
      label={`Comments on ${row.decisionRef ?? "this decision"}`} delivery={delivery} />
  );
}
