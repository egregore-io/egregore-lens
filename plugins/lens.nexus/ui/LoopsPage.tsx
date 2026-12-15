import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, ChevronDown, Circle, Download, Ellipsis, FileText, HardDrive, History, Pencil, Play, Plus, Trash2, TriangleAlert } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Delivery, KindMark, LoopInspector, Target, Toggle } from "./LoopInspector";
import { LoopDialog, LoopEditor } from "./LoopDialog";
import { canonicalTargetKey, humanJobName, humanResult, loopSchedule, loopTime, useLoopsList, type LoopCandidate, type LoopKind, type LoopRow, type LoopsBackend } from "./loopsApi";
import { AgentFilter, ProjectJobSummary, ScheduleDial } from "./ProjectJobs";
import "./loops.css";
import "./projectJobs.css";
import { ProjectJobLibrary } from "./ProjectJobLibrary";

type SectionId = "attention" | "scheduled" | "found" | "global";
type FoldChoices = Partial<Record<SectionId, boolean>>;
const LOOPS_FOLDED_KEY = "lens.nexus.loops.folded.v1";
const SECTION_IDS: readonly SectionId[] = ["attention", "scheduled", "found", "global"];

function flushStorage(): void {
  if (typeof window === "undefined") return;
  try {
    void (window as { lensElectron?: { flushStorage?: () => Promise<unknown> } }).lensElectron?.flushStorage?.()?.catch(() => undefined);
  } catch {
    // Browser commits localStorage asynchronously when desktop flush is unavailable.
  }
}

function readAllFolds(): Record<string, unknown> {
  if (typeof window === "undefined") return Object.create(null);
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(LOOPS_FOLDED_KEY) ?? "{}");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return Object.create(null);
    return Object.assign(Object.create(null), raw) as Record<string, unknown>;
  } catch {
    return Object.create(null);
  }
}

function readScopeFolds(scope: string): FoldChoices {
  const entry = readAllFolds()[scope];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return {};
  const record = entry as Record<string, unknown>;
  const out: FoldChoices = {};
  for (const key of SECTION_IDS) {
    if (typeof record[key] === "boolean") out[key] = record[key];
  }
  return out;
}

function writeScopeFolds(scope: string, choices: FoldChoices): void {
  if (typeof window === "undefined") return;
  const all = readAllFolds();
  if (Object.keys(choices).length === 0) delete all[scope];
  else all[scope] = choices;
  try {
    window.localStorage.setItem(LOOPS_FOLDED_KEY, JSON.stringify(all));
  } catch {
    return;
  }
  flushStorage();
}

function LoopGroup({ id, title, count, meta, expanded, onSetFolded, children }: {
  id: string;
  title: string;
  count: number;
  meta?: string;
  expanded: boolean;
  onSetFolded(folded: boolean): void;
  showLabels?: boolean;
  children: ReactNode;
}) {
  return <section className="nxl-group" data-folded={!expanded}>
    <h2>
      <button
        type="button"
        className="nxl-group-toggle"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => onSetFolded(expanded)}
        onKeyDown={event => {
          if (event.key === "ArrowLeft" && expanded) {
            event.preventDefault();
            onSetFolded(true);
          } else if (event.key === "ArrowRight" && !expanded) {
            event.preventDefault();
            onSetFolded(false);
          }
        }}
      >
        <ChevronDown size={14} className="nxl-chevron" data-open={expanded} aria-hidden="true" />
        <span>{title}</span>{" "}
        <small>{count}</small>
        {meta && <>{" "}<span className="nxl-group-meta">{meta}</span></>}
      </button>
    </h2>
    <div id={id} hidden={!expanded}>
      {expanded && children}
    </div>
  </section>;
}

export type LoopsPageProps = {
  backend: LoopsBackend;
  projectId?: string;
  targets?: readonly string[];
  /** Project display name for human-readable previews. */
  projectName?: string;
  /** Optional raw target -> human display label map (e.g. agent:a_* -> vector). */
  targetLabels?: ReadonlyMap<string, string>;
  /** Current remote suggestions; distinct from stable local-list matching. */
  wakeTargets?: readonly string[];
  gatewayUrl?: string;
  onDashboard?: () => void;
  /** Project mode (v23 C-007/C-008): show only this project's jobs, with an
   *  "All jobs" door to the machine-wide list instead of its Global group. */
  onOpenAllJobs?: () => void;
};

type Inspect = (log?: boolean) => void;
type ManagedActions = { edit(): void; remove(): void; toggle(): void; run(): void };

function ManagedRow({ row, project, targetLabels, selected, inspect, busy, runUnavailable, actions }: {
  row: LoopRow; project?: boolean; targetLabels?: ReadonlyMap<string, string>; selected: boolean; inspect: Inspect; busy: boolean; runUnavailable: boolean; actions: ManagedActions;
}) {
  const canManage = row.can_manage !== false;
  const canRun = !busy && canManage && !runUnavailable && (row.kind !== "watcher" || row.enabled === true);
  const desc = row.command?.trim() || null;
  const schedule = loopSchedule(row.schedule);
  const lastRun = row.last_run ? `Last ran ${loopTime(row.last_run)}` : "Never ran";
  const nextRun = row.enabled === false ? "Paused" : row.next_run ? `Next ${loopTime(row.next_run)}` : null;
  const title = humanJobName(row);
  return <li className="nxl-row nxl-row-clean" data-selected={selected} data-attention={!!row.attention} data-off={row.enabled === false}>
    <button className="nxl-row-main" onClick={() => inspect()} aria-label={`Inspect ${title}`}>
      {project ? <ProjectJobSummary job={row} targetLabels={targetLabels} /> : <>
        <KindMark kind={row.kind} />
        <span className="nxl-row-lines">
          <span className="nxl-row-line1">
            <b>{title}</b>
            {desc && <span className="nxl-row-desc">{desc}</span>}
          </span>
          <span className="nxl-row-line2">
            <Target name={row.target} labels={targetLabels} />
            <span aria-hidden="true">·</span>
            <Delivery mode={row.delivery} />
            <span aria-hidden="true">·</span>
            <span>{schedule}</span>
            <span aria-hidden="true">·</span>
            <span title={row.last_run ?? undefined}>{lastRun}{row.result ? ` (${humanResult(row.result)})` : ""}</span>
            {nextRun && <><span aria-hidden="true">·</span><span title={row.next_run ?? undefined}>{nextRun}</span></>}
            {row.scheduler === "in-process" && <><span aria-hidden="true">·</span><span>Runs while Nexus is running</span></>}
            {row.attention && <><span aria-hidden="true">·</span><span className="nxl-warn">{row.attention}</span></>}
          </span>
        </span>
      </>}
    </button>
    <div className="nxl-row-controls">
      <Toggle row={row} toggle={actions.toggle} busy={busy} />
      <DropdownMenu.Root><DropdownMenu.Trigger asChild>
        <button className="nxl-icon" disabled={busy} aria-label={`Actions for ${row.name}`}><Ellipsis size={16} /></button>
      </DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="nxl-menu" align="end" sideOffset={4}>
        <DropdownMenu.Item disabled={!canRun} onSelect={actions.run}><Play />Run now</DropdownMenu.Item>
        <DropdownMenu.Item disabled={!canManage} onSelect={actions.edit}><Pencil />Edit</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => inspect(true)}>{project ? <History /> : <FileText />}Open log</DropdownMenu.Item>
        <DropdownMenu.Separator className="nxl-menu-sep" />
        <DropdownMenu.Item disabled={!canManage} onSelect={actions.remove}><Trash2 />Delete</DropdownMenu.Item>
      </DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
    </div>
  </li>;
}

function FoundRow({ row, project, targetLabels, inspect, selected, busy, adopt }: {
  row: LoopCandidate; project?: boolean; targetLabels?: ReadonlyMap<string, string>; selected?: boolean; busy?: boolean; adopt?: () => void; inspect: Inspect;
}) {
  const schedule = loopSchedule(row.schedule);
  const title = humanJobName(row);
  return <li className="nxl-row nxl-row-clean nxl-found" data-selected={selected} data-attention={!!row.attention}>
    <button className="nxl-row-main" onClick={() => inspect()} aria-label={`Inspect ${title}`}>
      {project ? <ProjectJobSummary job={row} targetLabels={targetLabels} /> : <>
        <HardDrive size={15} className="nxl-found-icon" aria-hidden="true" />
        <span className="nxl-row-lines">
          <span className="nxl-row-line1">
            <b>{title}</b>
            <span className="nxl-row-desc">{row.unit ? "Background service" : "Scheduled task"} · Found on machine</span>
          </span>
          <span className="nxl-row-line2">
            <Target name={row.target} labels={targetLabels} />
            <span aria-hidden="true">·</span>
            <span>{row.enabled === null ? "Unknown" : row.enabled ? "On" : "Off"}</span>
            {schedule && <><span aria-hidden="true">·</span><span>{schedule}</span></>}
            {row.last_run && <><span aria-hidden="true">·</span><span>Last ran {loopTime(row.last_run)}</span></>}
            {row.attention && <><span aria-hidden="true">·</span><span className="nxl-warn">{row.attention}</span></>}
          </span>
        </span>
      </>}
    </button>
    <div className="nxl-row-controls">
      <button type="button" className="nxl-btn" aria-label="Open log" onClick={() => inspect(true)}>{project && <History size={15} aria-hidden="true" />}<span>Open log</span></button>
      {!project && adopt && <button type="button" className="nxl-btn" disabled={busy} aria-label={`Adopt ${title}`} onClick={adopt}>
        <Download size={13} />Adopt</button>}
    </div>
  </li>;
}

const kinds: readonly LoopKind[] = ["reminder", "script", "watcher"];
const kindLabels = { reminder: "Reminders", script: "Scripts", watcher: "Watchers" };

export function LoopsPage(props: LoopsPageProps) {
  return <LoopsView key={props.projectId ? JSON.stringify([props.projectId, props.gatewayUrl]) : "global"} {...props} />;
}

function LoopsView({ backend, projectId, projectName, targets = [], targetLabels, wakeTargets = targets, gatewayUrl, onDashboard, onOpenAllJobs }: LoopsPageProps) {
  const { data, globalData: listedGlobal, error, refresh } = useLoopsList(backend, projectId, targets, gatewayUrl, !onOpenAllJobs);
  // With an All jobs door, machine-wide jobs live behind it, not in this list.
  const globalData = projectId && onOpenAllJobs ? null : listedGlobal;
  const library = Boolean(projectId && onOpenAllJobs);
  const foldScope = projectId ?? "global";
  const sectionBaseId = useId();
  const [folded, setFolded] = useState<FoldChoices>(() => readScopeFolds(foldScope));
  const [filterFolded, setFilterFolded] = useState<FoldChoices>({});
  const [kind, setKind] = useState<LoopKind | null>(null);
  const [agent, setAgent] = useState<string | null | undefined>(undefined);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [inspector, setInspector] = useState<{ id: string; logFocus: number } | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [editor, setEditor] = useState<LoopRow | "new" | null>(null);
  const [deletion, setDeletion] = useState<LoopRow | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [feedback, setFeedback] = useState({ text: "", failed: false });
  const [version, setVersion] = useState(0);
  const loops = data?.loops ?? [];
  const found = data?.candidates ?? [];
  const projectLoopIds = new Set(loops.map(row => row.id));
  const projectCandidateIds = new Set(found.map(row => row.id));
  const globalLoops = projectId
    ? (globalData?.loops ?? []).filter(row => !row.project && !projectLoopIds.has(row.id))
    : [];
  const globalFound = projectId
    ? (globalData?.candidates ?? []).filter(row => !projectCandidateIds.has(row.id))
    : [];
  const globalAll = [...globalLoops, ...globalFound];
  const offline = data?.companion_ready === false &&
    (data.scheduler === "in-process" || [...loops, ...globalLoops].some(row => row.scheduler === "in-process"));
  const all = [...loops, ...found];
  const filterPool = [...all, ...globalAll];
  const agentGroups = new Map<string, { sample: string | null; count: number }>();
  for (const row of filterPool) {
    const key = canonicalTargetKey(row.target, targetLabels);
    const existing = agentGroups.get(key);
    if (existing) existing.count += 1;
    else agentGroups.set(key, { sample: row.target, count: 1 });
  }
  const agentNames = [...agentGroups.values()].map(entry => entry.sample);
  const selectedAgentKey = agent === undefined ? undefined : canonicalTargetKey(agent, targetLabels);
  const needsAttention = all.filter(row => row.attention).length;
  const filterNeedsAttention = filterPool.filter(row => row.attention).length;
  const visible = (row: LoopRow | LoopCandidate) => (!kind || row.kind === kind) &&
    (selectedAgentKey === undefined || canonicalTargetKey(row.target, targetLabels) === selectedAgentKey) && (!attentionOnly || !!row.attention);
  const shown = loops.filter(visible);
  const foundShown = found.filter(visible);
  const globalLoopsShown = [
    ...globalLoops.filter(row => visible(row) && !!row.attention),
    ...globalLoops.filter(row => visible(row) && !row.attention),
  ];
  const globalFoundShown = globalFound.filter(visible);
  const globalShownCount = globalLoopsShown.length + globalFoundShown.length;
  const hasActiveFilter = kind !== null || agent !== undefined || attentionOnly;
  const isFolded = (id: SectionId) => (hasActiveFilter ? filterFolded[id] === true : (folded[id] ?? id === "global"));
  const setSectionFolded = (id: SectionId, next: boolean) => {
    if (hasActiveFilter) {
      setFilterFolded(old => ({ ...old, [id]: next }));
      return;
    }
    const updated = { ...folded, [id]: next };
    setFolded(updated);
    writeScopeFolds(foldScope, updated);
  };
  const deadlines = loops.filter(row => row.enabled && row.next_run).sort((a, b) => Date.parse(a.next_run!) - Date.parse(b.next_run!));
  const next = deadlines[0];
  const currentManagedIds = new Set([...loops, ...globalLoops].map(row => row.id));
  const currentManagedIdsRef = useRef(currentManagedIds);
  currentManagedIdsRef.current = currentManagedIds;
  const activeDeletion = deletion && currentManagedIds.has(deletion.id) ? deletion : null;
  const activeEditor = editor === "new" ? "new" : editor && currentManagedIds.has(editor.id) ? editor : null;
  const inspected = filterPool.find(row => row.id === inspector?.id);
  useEffect(() => {
    if (deletion && !currentManagedIds.has(deletion.id)) setDeletion(null);
    if (editor && editor !== "new" && !currentManagedIds.has(editor.id)) setEditor(null);
    if (inspector && !filterPool.some(row => row.id === inspector.id)) setInspector(null);
    // Re-evaluate staged dialogs whenever the current project/global snapshots update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deletion, editor, inspector, data, globalData]);
  const inspect = (id: string, log = false) => {
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setInspector({ id, logFocus: log ? Date.now() : 0 });
  };
  const closeInspector = () => {
    setInspector(null);
    returnTo.current?.focus();
  };
  const mutate = async (action: "run" | "set_enabled" | "delete", row: LoopRow) => {
    if (writing.current) return;
    if (!currentManagedIdsRef.current.has(row.id)) {
      if (action === "delete") setDeletion(null);
      return;
    }
    writing.current = true;
    setBusy(true);
    setFeedback({ text: "", failed: false });
    try {
      await backend.invoke(`loops_${action}`, { loopId: row.id, ...(action === "set_enabled" ? { enabled: !row.enabled } : {}) });
      if (action === "delete") {
        setDeletion(null);
        if (inspector?.id === row.id) closeInspector();
      }
      setFeedback({ text: action === "run" ? `Run requested for ${row.name}.` : "", failed: false });
      setVersion(n => n + 1);
      await refresh();
    } catch {
      setFeedback({ text: `Could not ${action === "set_enabled" ? "change the state of" : action} ${row.name}.`, failed: true });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const adoptJob = async (row: LoopCandidate) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setFeedback({ text: "", failed: false });
    const title = humanJobName(row);
    try {
      const receipt = await backend.invoke<{ id: string }>("loops_adopt", {
        loopId: row.id,
        ...(projectId ? { project: projectId } : {}),
      });
      setFeedback({ text: `Adopted ${title} into Nexus.`, failed: false });
      setVersion(n => n + 1);
      await refresh();
      if (inspector?.id === row.id && receipt?.id) {
        setInspector({ id: receipt.id, logFocus: 0 });
      }
    } catch {
      setFeedback({ text: `Could not adopt ${title}.`, failed: true });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const actions = (row: LoopRow): ManagedActions => ({
    run: () => { void mutate("run", row); }, toggle: () => { void mutate("set_enabled", row); },
    edit: () => setEditor(row), remove: () => { setFeedback({ text: "", failed: false }); setDeletion(row); },
  });
  const groups = [
    { id: "attention" as const, title: "Needs attention", rows: shown.filter(row => !!row.attention) },
    { id: "scheduled" as const, title: "Scheduled and always on", rows: shown.filter(row => !row.attention) },
  ].filter(group => group.rows.length > 0);
  const visibleSectionIds: SectionId[] = [
    ...groups.map(group => group.id),
    ...(foundShown.length > 0 ? ["found" as const] : []),
    ...(globalShownCount > 0 ? ["global" as const] : []),
  ];
  const firstExpandedSection = visibleSectionIds.find(id => !isFolded(id));
  const noProjectRows = groups.length + foundShown.length === 0;
  const activeCount = loops.filter(r => r.enabled === true).length;
  const pausedCount = loops.filter(r => r.enabled === false).length;
  return <div className="nxl-shell">
    <div className="nxl-split" data-inspecting={!!inspected}>
      <main className="nxl-main" aria-label="Jobs">
        <div className="nxl-body">
          {!projectId && (
            <>
              <nav className="nx-crumb nxl-crumb-nav" aria-label="Breadcrumb">
                {onDashboard && (
                  <>
                    <button type="button" className="nx-crumb-btn" onClick={onDashboard}>
                      <ArrowLeft size={13} aria-hidden="true" />
                      <span>Nexus</span>
                    </button>
                    <span className="nx-crumb-sep" aria-hidden="true">/</span>
                  </>
                )}
                <span className="nx-crumb-cur">Jobs</span>
              </nav>
              <header className="nxl-hero">
                <div className="nxl-hero-copy">
                  <h1>Jobs</h1>
                  <p>Every recurring job on this Gateway: what it does, where it posts, when it last ran.</p>
                </div>
                <div className="nxl-top-acts">
                {onOpenAllJobs && <button type="button" className="nxl-btn" onClick={onOpenAllJobs}>All jobs<ArrowUpRight size={14} aria-hidden="true" /></button>}
                <button type="button" className="nxl-btn nxl-primary" onClick={() => setEditor("new")}><Plus size={15} />New job</button>
              </div>
              </header>
            </>
          )}
          {projectId && !library && (
            <header className="nxl-top">
              <ScheduleDial />
              <div className="nxl-project-heading">
                <h1>Scheduled jobs</h1>
                {data && <div className="nxl-summary" aria-label="Job totals">
                  {loops.length ? <>
                    <span><i className="nxl-dot" /><b>{activeCount}</b> active</span>
                    <span><Circle size={10} /><b>{pausedCount}</b> paused</span>
                  </> : <span>No managed jobs</span>}
                  <span><HardDrive size={15} aria-hidden="true" /><b>{found.length}</b> found</span>
                  {needsAttention > 0 && <span className="nxl-warn"><TriangleAlert size={14} />{needsAttention} need{needsAttention === 1 ? "s" : ""} attention</span>}
                  {next && <span className="nxl-next-summary">Next <KindMark project kind={next.kind} /><b>{loopTime(next.next_run)}</b> {next.name}</span>}
                </div>}
              </div>
              <div className="nxl-top-acts">
                {onOpenAllJobs && <button type="button" className="nxl-btn" onClick={onOpenAllJobs}>All jobs<ArrowUpRight size={14} aria-hidden="true" /></button>}
                <button type="button" className="nxl-btn nxl-primary" onClick={() => setEditor("new")}><Plus size={15} />New job</button>
              </div>
            </header>
          )}
          {!projectId && data && (
            <div className="nx-metrics nx-metrics-3 nxl-metrics" aria-label="Job totals">
              <div className="nx-metric-tile">
                <span className="nx-metric-lbl">Jobs</span>
                <span className="nx-metric-val">{loops.length}</span>
                <span className="nx-metric-sub">{activeCount} active</span>
              </div>
              <div className="nx-metric-tile">
                <span className="nx-metric-lbl">Paused</span>
                <span className="nx-metric-val">{pausedCount}</span>
                <span className="nx-metric-sub">{next ? `next ${loopTime(next.next_run)}` : "paused"}</span>
              </div>
              <div className="nx-metric-tile">
                <span className="nx-metric-lbl">Needs attention</span>
                <span className={`nx-metric-val${needsAttention > 0 ? " nxl-warn" : ""}`}>{needsAttention}</span>
                <span className="nx-metric-sub">{found.length} found on machine</span>
              </div>
            </div>
          )}
          {offline && <p role="status" className="nxl-notice">Background job scheduler is offline. Start Nexus to run scheduled jobs.</p>}
          {error && <p role="alert" className="nxl-error">{error} <button className="nxl-btn" onClick={() => void refresh()}>Retry</button></p>}
          {feedback.text && !activeDeletion && <p role={feedback.failed ? "alert" : "status"} className={feedback.failed ? "nxl-error" : "nxl-notice"}>{feedback.text}</p>}
          {!data && !error && <p role="status">Reading jobs…</p>}
          {library && onOpenAllJobs && <ProjectJobLibrary
            jobs={data ? all : null} targetLabels={targetLabels} openAll={onOpenAllJobs} create={() => setEditor("new")}
            inspect={inspect} selected={inspected?.id} />}
          {data && !library && <>
            {filterPool.length > 0 && <div className="nxl-filters">
              {projectId ? <AgentFilter agents={agentNames} selected={agent} labels={targetLabels} choose={value => { setAgent(value); setFilterFolded({}); }} />
                : <div role="group" aria-label="Filter by agent"><small>Agent</small>
                <button aria-pressed={agent === undefined} onClick={() => { setAgent(undefined); setFilterFolded({}); }}>All</button>
                {agentNames.map(name => {
                  const key = canonicalTargetKey(name, targetLabels);
                  const count = agentGroups.get(key)?.count ?? 0;
                  return <button key={key} aria-pressed={selectedAgentKey === key} onClick={() => { setAgent(name); setFilterFolded({}); }}>
                    <Target name={name} labels={targetLabels} /> <span>{count}</span></button>;
                })}
              </div>}
              <div className="nxl-kinds" role="group" aria-label="Filter by kind"><small>Kind</small><button aria-pressed={!kind} onClick={() => { setKind(null); setFilterFolded({}); }}>All</button>
                {kinds.map(k => <button key={k} aria-pressed={kind === k} onClick={() => { setKind(k); setFilterFolded({}); }}>
                  {!projectId && <KindMark kind={k} />}{kindLabels[k]} <span>{filterPool.filter(row => row.kind === k).length}</span></button>)}
              </div>
              <button aria-pressed={attentionOnly} className="nxl-attention-filter" onClick={() => { setAttentionOnly(!attentionOnly); setFilterFolded({}); }}>
                <TriangleAlert size={12} />Needs attention {filterNeedsAttention}</button>
            </div>}
            {groups.map(({ id, title, rows }) => <LoopGroup key={id} id={`${sectionBaseId}-${id}`} title={title} count={rows.length}
              expanded={!isFolded(id)} onSetFolded={next => setSectionFolded(id, next)} showLabels={firstExpandedSection === id}>
              <ul>{rows.map(row => <ManagedRow project={!!projectId} targetLabels={targetLabels} key={row.id} row={row} busy={busy} runUnavailable={offline && row.scheduler === "in-process"} selected={inspected?.id === row.id}
                inspect={log => inspect(row.id, log)} actions={actions(row)} />)}</ul>
            </LoopGroup>)}
            {foundShown.length > 0 && <LoopGroup id={`${sectionBaseId}-found`} title="Found on this machine" count={foundShown.length} meta="Ready to adopt"
              expanded={!isFolded("found")} onSetFolded={next => setSectionFolded("found", next)} showLabels={firstExpandedSection === "found"}>
              <ul>{foundShown.map(row => <FoundRow project={!!projectId} targetLabels={targetLabels} selected={projectId ? inspected?.id === row.id : undefined} key={row.id} row={row} busy={busy} adopt={!projectId ? () => { void adoptJob(row); } : undefined} inspect={log => inspect(row.id, log)} />)}</ul>
            </LoopGroup>}
            {projectId && noProjectRows && !hasActiveFilter && <div className="nxl-empty"><strong>No jobs for this project.</strong><p>Use New job to schedule a reminder, run a script or start a watcher.</p></div>}
            {globalShownCount > 0 && <LoopGroup id={`${sectionBaseId}-global`} title="Global" count={globalShownCount} meta="Machine-wide"
              expanded={!isFolded("global")} onSetFolded={next => setSectionFolded("global", next)} showLabels={firstExpandedSection === "global"}>
              <ul>
                {globalLoopsShown.map(row => <ManagedRow project={!!projectId} targetLabels={targetLabels} key={row.id} row={row} busy={busy} runUnavailable={offline && row.scheduler === "in-process"} selected={inspected?.id === row.id}
                  inspect={log => inspect(row.id, log)} actions={actions(row)} />)}
                {globalFoundShown.map(row => <FoundRow project={!!projectId} targetLabels={targetLabels} selected={projectId ? inspected?.id === row.id : undefined} key={row.id} row={row} busy={busy} adopt={!projectId ? () => { void adoptJob(row); } : undefined} inspect={log => inspect(row.id, log)} />)}
              </ul>
            </LoopGroup>}
            {noProjectRows && globalShownCount === 0 && (hasActiveFilter || !projectId) && <div className="nxl-empty"><p>{filterPool.length
              ? "No jobs match these filters." : "No jobs found on this machine."}</p>
              {projectId && hasActiveFilter && <button className="nxl-btn" type="button" onClick={() => {
                setKind(null); setAgent(undefined); setAttentionOnly(false); setFilterFolded({});
              }}>Clear filters</button>}
            </div>}
          </>}
        </div>
      </main>
      {inspected && <LoopInspector project={!!projectId} targetLabels={targetLabels} key={inspected.id} backend={backend} item={inspected} busy={busy} runUnavailable={offline && inspected.origin === "managed" && inspected.scheduler === "in-process"} close={closeInspector}
        logFocus={inspector?.logFocus ?? 0} version={version}
        adopt={!projectId && inspected.origin !== "managed" ? () => { void adoptJob(inspected); } : undefined}
        edit={() => inspected.origin === "managed" && actions(inspected).edit()}
        run={() => inspected.origin === "managed" && actions(inspected).run()}
        toggle={() => inspected.origin === "managed" && actions(inspected).toggle()}
        remove={() => inspected.origin === "managed" && actions(inspected).remove()} />}
    </div>
    {activeEditor && <LoopEditor row={activeEditor === "new" ? undefined : activeEditor} backend={backend} projectId={projectId} projectName={projectName} targets={wakeTargets} targetLabels={targetLabels}
      scheduler={activeEditor === "new" ? data?.scheduler : activeEditor.scheduler}
      canSubmit={activeEditor === "new" ? undefined : () => currentManagedIdsRef.current.has(activeEditor.id)}
      close={() => setEditor(null)} saved={() => { setEditor(null); setVersion(n => n + 1); void refresh(); }} />}
    {activeDeletion && <LoopDialog title="Delete job" busy={busy} close={() => setDeletion(null)} submit={event => { event.preventDefault(); void mutate("delete", activeDeletion); }}
      footer={<><button className="nxl-btn" type="button" disabled={busy} onClick={() => setDeletion(null)}>Cancel</button>
        <button className="nxl-btn nxl-primary" disabled={busy}>{busy ? "Deleting…" : "Delete job"}</button></>}>
      <div className="nxl-confirm"><p>Delete {activeDeletion.name} and stop its scheduled work?</p>{feedback.failed && <p className="nxl-error" role="alert">{feedback.text}</p>}</div>
    </LoopDialog>}
  </div>;
}
