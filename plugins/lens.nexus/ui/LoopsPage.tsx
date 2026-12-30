import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Circle, Ellipsis, HardDrive, History, Pencil, Play, Plus, RotateCcw, ShieldCheck, ShieldOff, Trash2, TriangleAlert } from "lucide-react";
import { humanDisplayName } from "@/lib/humanLabels";
import { DropdownMenu } from "radix-ui";
import { ColumnMotion } from "@/ui/design/motion/ColumnMotion";
import { FormField } from "@lens/plugin";
import { Button, Select } from "@lens/plugin";
import { DetailPage, KeyValueRow, ListRow, PageHeader, Panel, SegmentedTabs, StatePanel, StatusPill } from "./components/kit";
import { AuthorityMark, KindMark, LoopInspector, Toggle } from "./LoopInspector";
import { LoopEditor } from "./LoopDialog";
import { JobFilterBar, JobTable, MachinePanels, filterJobs, filtersActive, jobNeedsAttention, noFilters, type Job, type JobFilters } from "./JobParts";
import { JobAside } from "./JobAside";
import { CliLine, CliToggle, ConfirmOverlay, IdentityConfirm } from "./ScriptIdentity";
import { attachIdentities, identityNeedsAttention, scriptIdentitySourceKey, scriptsCli, useSystemIdentities, type SystemIdentity } from "./systemIdentities";
import type { NexusUi } from "./runtime";

/** Script identities with no job, under the same filters as the jobs (they are scripts with no agent). */
function filterIdentities(identities: readonly SystemIdentity[], filters: JobFilters): SystemIdentity[] {
  if ((filters.kind && filters.kind !== "script") || filters.agent) return [];
  const terms = filters.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return identities.filter(identity => (!filters.attention || identityNeedsAttention(identity))
    && terms.every(term => identity.name.toLowerCase().includes(term)));
}
import { canonicalTargetKey, jobErrorText, humanJobName, humanOwner, humanKind, loopSchedule, loopTime, useLoopsList, type LoopCandidate, type LoopKind, type LoopReceipt, type LoopRow, type LoopsBackend } from "./loopsApi";
import { AgentFilter, ProjectJobSummary, ScheduleDial } from "./ProjectJobs";
import { LoopKindStrip } from "./LoopKindStrip";
import { projectJob } from "./projectJobModel";
import "./loops.css";
import "./projectJobs.css";
import { ProjectJobLibrary } from "./ProjectJobLibrary";

type SectionId = "attention" | "scheduled" | "found" | "global";
type FoldChoices = Partial<Record<SectionId, boolean>>;
const LOOPS_FOLDED_KEY = "lens.nexus.loops.folded";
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
  ui?: NexusUi;
  projectId?: string;
  targets?: readonly string[];
  /** Project display name for human-readable previews. */
  projectName?: string;
  /** Optional raw target -> human display label map (e.g. agent:a_* -> worker). */
  targetLabels?: ReadonlyMap<string, string>;
  /** Current remote suggestions; distinct from stable local-list matching. */
  wakeTargets?: readonly string[];
  gatewayUrl?: string;
  onDashboard?: () => void;
  /** Project mode (C-007/C-008): show only this project's jobs, with an
   *  "All jobs" door to the machine-wide list instead of its Global group. */
  onOpenAllJobs?: () => void;
  /** Open an agent's profile from a job's owner or recipient row. */
  onOpenAgent?: (target: string) => void;
  /** Agents on this machine a found job can be adopted for (exact agent ids). */
  owners?: readonly { agentId: string; name: string }[];
  /** Optional initial search filter (e.g., when opened from a notification chip). */
  initialQuery?: string;
};

type Inspect = (log?: boolean) => void;
type ManagedActions = { edit(): void; remove(): void; toggle(): void; run(): void; register(): void };

function ManagedRow({ row, targetLabels, selected, inspect, busy, runUnavailable, actions }: {
  row: LoopRow; targetLabels?: ReadonlyMap<string, string>; selected: boolean; inspect: Inspect; busy: boolean; runUnavailable: boolean; actions: ManagedActions;
}) {
  const canManage = row.can_manage !== false;
  const canRun = !busy && canManage && !runUnavailable && (row.kind !== "watcher" || row.enabled === true);
  const title = humanJobName(row);
  const controls = (
    <div className="nxl-row-controls">
      <AuthorityMark row={row} />
      <Toggle row={row} toggle={actions.toggle} busy={busy} />
      <DropdownMenu.Root><DropdownMenu.Trigger asChild>
        <button className="nxl-icon" disabled={busy} aria-label={`Actions for ${row.name}`}><Ellipsis size={16} /></button>
      </DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="nxl-menu" align="end" sideOffset={4}>
        <DropdownMenu.Item disabled={!canRun} onSelect={actions.run}><Play />Run now</DropdownMenu.Item>
        <DropdownMenu.Item disabled={!canManage} onSelect={actions.edit}><Pencil />Edit</DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => inspect(true)}><History />Open log</DropdownMenu.Item>
        {row.authority === "plain" && <DropdownMenu.Item onSelect={actions.register}><ShieldCheck />Register</DropdownMenu.Item>}
        <DropdownMenu.Separator className="nxl-menu-sep" />
        <DropdownMenu.Item disabled={!canManage} onSelect={actions.remove}><Trash2 />Delete</DropdownMenu.Item>
      </DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
    </div>
  );
  return <li className="nxl-row nxl-row-clean" data-selected={selected} data-attention={!!row.attention} data-off={row.enabled === false}>
    <button className="nxl-row-main" onClick={() => inspect()} aria-label={`Inspect ${title}`}>
      <ProjectJobSummary job={row} targetLabels={targetLabels} />
    </button>
    {controls}
  </li>;
}

function FoundRow({ row, targetLabels, inspect, selected }: {
  row: LoopCandidate; targetLabels?: ReadonlyMap<string, string>; selected?: boolean; busy?: boolean; inspect: Inspect;
}) {
  const title = humanJobName(row);
  return <li className="nxl-row nxl-row-clean nxl-found" data-selected={selected} data-attention={!!row.attention}>
    <button className="nxl-row-main" onClick={() => inspect()} aria-label={`Inspect ${title}`}>
      <ProjectJobSummary job={row} targetLabels={targetLabels} />
    </button>
    <div className="nxl-row-controls">
      <button type="button" className="nxl-btn" aria-label="Open log" onClick={() => inspect(true)}><History size={15} aria-hidden="true" /><span>Open log</span></button>
    </div>
  </li>;
}

/** A scheduled job's row switch and ⋯ menu on the machine-wide list (scripts design). */
function RowControls({ row, identity, busy, identityDisabled = false, runUnavailable, actions, openLog, changeIdentity }: {
  row: LoopRow; identity?: SystemIdentity; busy: boolean; identityDisabled?: boolean; runUnavailable: boolean; actions: ManagedActions;
  openLog(): void; changeIdentity(identity: SystemIdentity): void;
}) {
  const canManage = row.can_manage !== false;
  const canRun = !busy && canManage && !runUnavailable && (row.kind !== "watcher" || row.enabled === true);
  return <>
    <AuthorityMark row={row} />
    <Toggle row={row} toggle={actions.toggle} busy={busy} />
    <DropdownMenu.Root><DropdownMenu.Trigger asChild>
      <button type="button" className="nxl-icon" disabled={busy} aria-label={`Actions for ${row.name}`}><Ellipsis size={16} /></button>
    </DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="nxl-menu" align="end" sideOffset={4}>
      <DropdownMenu.Item disabled={!canRun} onSelect={actions.run}><Play />Run now</DropdownMenu.Item>
      <DropdownMenu.Item disabled={!canManage} onSelect={actions.edit}><Pencil />Edit</DropdownMenu.Item>
      <DropdownMenu.Item onSelect={openLog}><History />Open log</DropdownMenu.Item>
      {row.authority === "plain" && <DropdownMenu.Item onSelect={actions.register}><ShieldCheck />Register</DropdownMenu.Item>}
      <DropdownMenu.Separator className="nxl-menu-sep" />
      <DropdownMenu.Item className="nxj-menu-danger" disabled={!canManage} onSelect={actions.remove}><Trash2 />Delete</DropdownMenu.Item>
      {identity && <DropdownMenu.Item disabled={busy || identityDisabled} className={identity.state === "revoked" ? undefined : "nxj-menu-danger"} onSelect={() => changeIdentity(identity)}>
        {identity.state === "revoked" ? <RotateCcw /> : <ShieldOff />}{identity.state === "revoked" ? "Restore" : "Revoke"}
      </DropdownMenu.Item>}
    </DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
  </>;
}

export function LoopsPage(props: LoopsPageProps) {
  return <LoopsView key={props.projectId ? JSON.stringify([props.projectId, props.gatewayUrl]) : "global"} {...props} />;
}

function LoopsView({ backend, ui, projectId, projectName, targets = [], targetLabels, wakeTargets = targets, gatewayUrl, onOpenAllJobs, onOpenAgent, owners = [], initialQuery }: LoopsPageProps) {
  const { data, globalData: listedGlobal, error, refresh } = useLoopsList(backend, projectId, targets, gatewayUrl, !onOpenAllJobs);
  // With an All jobs door, machine-wide jobs live behind it, not in this list.
  const globalData = projectId && onOpenAllJobs ? null : listedGlobal;
  const library = Boolean(projectId && onOpenAllJobs);
  const foldScope = projectId ?? "global";
  const sectionBaseId = useId();
  const [folded, setFolded] = useState<FoldChoices>(() => readScopeFolds(foldScope));
  const [filterFolded, setFilterFolded] = useState<FoldChoices>({});
  const [kind, setKind] = useState<LoopKind | null>(null);
  const [query, setQuery] = useState(() => initialQuery?.trim() ?? "");
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const [agent, setAgent] = useState<string | null | undefined>(undefined);
  const [attentionOnly, setAttentionOnly] = useState(false);
  // full: the job's whole page (Run history) instead of the inspector beside the list.
  const [inspector, setInspector] = useState<{ id: string; logFocus: number; full?: boolean } | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [editor, setEditor] = useState<LoopRow | "new" | null>(null);
  const [editorSchedule, setEditorSchedule] = useState(false);
  const [jobFilters, setJobFilters] = useState<JobFilters>(() =>
    initialQuery?.trim() ? { ...noFilters, query: initialQuery.trim() } : noFilters,
  );
  useEffect(() => {
    const next = initialQuery?.trim();
    if (!next) return;
    setQuery(next);
    setJobFilters((prev) => ({ ...prev, query: next }));
  }, [initialQuery]);
  const [adoption, setAdoption] = useState<string | null>(null);
  const [scope, setScope] = useState<string | null>(null);
  const [review, setReview] = useState<LoopRow | null>(null);
  const [deletion, setDeletion] = useState<LoopRow | null>(null);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [feedback, setFeedback] = useState({ text: "", failed: false });
  const [version, setVersion] = useState(0);
  // Script identities belong to the machine-wide Jobs page, not a project's job list.
  const scripts = useSystemIdentities(backend, !projectId, ui, gatewayUrl);
  type PendingIdentityChange = Readonly<{
    identity: SystemIdentity;
    action: "revoke" | "restore";
    sourceKey: string;
    expectedGatewayUrl?: string;
    expectedSourceGeneration?: string;
  }>;
  const [identityChange, setIdentityChange] = useState<PendingIdentityChange | null>(null);
  useEffect(() => {
    setIdentityChange(null);
  }, [scripts.sourceKey, scripts.canMutate]);
  const [listCli, setListCli] = useState(false);
  const catalog = data?.loops ?? [];
  const projects = [...new Set(catalog.flatMap(row => row.project ? [row.project] : []))].sort();
  const currentScope = scope && projects.includes(scope) ? scope : null;
  const loops = currentScope ? catalog.filter(row => row.project === currentScope) : catalog;
  const found = currentScope ? [] : data?.candidates ?? [];
  const candidate = found.find(row => row.id === adoption);
  useEffect(() => {
    if (!candidate && adoption) setAdoption(null);
    if (!currentScope && scope) setScope(null);
  }, [candidate, adoption, currentScope, scope]);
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
  const attached = attachIdentities(filterPool, scripts.identities || []);
  const identityFor = (row: { id: string }) => attached.byJob.get(row.id);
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
  const visible = (row: LoopRow | LoopCandidate) => {
    if (kind && row.kind !== kind) return false;
    if (selectedAgentKey !== undefined && canonicalTargetKey(row.target, targetLabels) !== selectedAgentKey) return false;
    if (attentionOnly && !row.attention) return false;
    if (!terms.length) return true;
    const search = projectJob(row, targetLabels).search;
    return terms.every(term => search.includes(term));
  };
  const shown = loops.filter(visible);
  const foundShown = found.filter(visible);
  const globalLoopsShown = [
    ...globalLoops.filter(row => visible(row) && !!row.attention),
    ...globalLoops.filter(row => visible(row) && !row.attention),
  ];
  const globalFoundShown = globalFound.filter(visible);
  const globalShownCount = globalLoopsShown.length + globalFoundShown.length;
  const hasActiveFilter = terms.length > 0 || kind !== null || agent !== undefined || attentionOnly;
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
  const mutate = async (action: "run" | "set_enabled" | "delete" | "register", row: LoopRow) => {
    if (writing.current) return;
    if (!currentManagedIdsRef.current.has(row.id)) {
      if (action === "delete") setDeletion(null);
      return;
    }
    if (action === "register" && !row.program_sha256) {
      setFeedback({ text: `Could not register ${row.name}: reload to read its current program first.`, failed: true });
      return;
    }
    writing.current = true;
    setBusy(true);
    setFeedback({ text: "", failed: false });
    try {
      const receipt = await backend.invoke<LoopReceipt>(`loops_${action}`, {
        loopId: row.id,
        ...(action === "set_enabled" ? { enabled: !row.enabled } : {}),
        ...(action === "register" ? { expectedSha256: row.program_sha256 } : {}),
      });
      if (action === "delete") {
        setDeletion(null);
        if (inspector?.id === row.id) closeInspector();
      }
      const refused = action === "register" && receipt?.authority !== "registered";
      setFeedback({
        text: action === "run" ? `Run requested for ${row.name}.`
          : refused ? `${receipt?.authority_reason ?? "Not registered"}.`
          : action === "register" ? `${row.name} now runs with your authority.` : "",
        failed: refused,
      });
      setVersion(n => n + 1);
      await refresh();
    } catch (err) {
      const detail = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      setFeedback({
        text: action === "register" && /changed|does not match|missing/i.test(detail)
          ? SCRIPT_CHANGED
          : `Could not ${action === "set_enabled" ? "change the state of" : action} ${row.name}.`,
        failed: true,
      });
      if (action === "register") await refresh();
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const adoptJob = async (row: LoopCandidate, ownerId: string | null) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setFeedback({ text: "", failed: false });
    const title = humanJobName(row);
    try {
      const receipt = await backend.invoke<{ id: string }>("loops_adopt", {
        loopId: row.id,
        ...(projectId ? { project: projectId } : {}),
        ...(ownerId ? { ownerId } : {}),
      });
      setAdoption(null);
      setFeedback({ text: `Adopted ${title} into Nexus.`, failed: false });
      setVersion(n => n + 1);
      await refresh();
      if (inspector?.id === row.id && receipt?.id) {
        setInspector({ id: receipt.id, logFocus: 0 });
      }
    } catch (err) {
      setFeedback({ text: jobErrorText(err) ?? `Could not adopt ${title}.`, failed: true });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const actions = (row: LoopRow): ManagedActions => ({
    run: () => { void mutate("run", row); }, register: () => setReview({ ...row }), toggle: () => { void mutate("set_enabled", row); },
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
  const scopeLabel = (id: string) => /^[0-9a-f]{32}$/i.test(id) ? "Project " + (projects.indexOf(id) + 1) : id;
  const openEditor = (row: LoopRow | "new", schedule = false) => { setEditorSchedule(schedule); setEditor(row); };
  const askIdentityChange = (identity: SystemIdentity) => {
    if (!scripts.canMutate) return;
    const snap = ui?.store?.getSnapshot?.();
    const expectedGatewayUrl = ui ? (gatewayUrl ?? snap?.status?.gatewayUrl ?? "").trim() : undefined;
    const expectedSourceGeneration = ui ? (snap?.status?.sourceGeneration?.trim() ?? "") : undefined;
    setFeedback({ text: "", failed: false });
    setIdentityChange({
      identity,
      action: identity.state === "revoked" ? "restore" : "revoke",
      sourceKey: scripts.sourceKey,
      expectedGatewayUrl,
      expectedSourceGeneration,
    });
  };
  const changeIdentity = async (pending: PendingIdentityChange) => {
    if (writing.current || !scripts.canMutate) {
      setIdentityChange(null);
      return;
    }
    const liveSourceKey = scriptIdentitySourceKey(ui, gatewayUrl);
    if (pending.sourceKey !== scripts.sourceKey || pending.sourceKey !== liveSourceKey) {
      setIdentityChange(null);
      return;
    }
    const matched = Array.isArray(scripts.identities)
      ? scripts.identities.find(
          (row) =>
            row.name === pending.identity.name &&
            row.agentId === pending.identity.agentId &&
            (pending.action === "revoke" ? row.state !== "revoked" : row.state === "revoked"),
        )
      : undefined;
    if (!matched) {
      setIdentityChange(null);
      return;
    }
    writing.current = true;
    setBusy(true);
    try {
      await scripts.setState(pending.identity.name, pending.action, {
        sourceKey: pending.sourceKey,
        agentId: pending.identity.agentId,
        expectedGatewayUrl: pending.expectedGatewayUrl,
        expectedSourceGeneration: pending.expectedSourceGeneration,
      });
      setIdentityChange(null);
      setFeedback({
        text: pending.action === "revoke" ? `Revoked ${pending.identity.name}.` : `Restored ${pending.identity.name}.`,
        failed: false,
      });
    } catch {
      setIdentityChange(null);
      setFeedback({ text: `Could not ${pending.action} ${pending.identity.name}.`, failed: true });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const pendingIdentityChange =
    scripts.canMutate &&
    identityChange &&
    identityChange.sourceKey === scripts.sourceKey &&
    Array.isArray(scripts.identities) &&
    scripts.identities.some(
      (row) =>
        row.name === identityChange.identity.name &&
        row.agentId === identityChange.identity.agentId &&
        (identityChange.action === "revoke" ? row.state !== "revoked" : row.state === "revoked"),
    )
      ? identityChange
      : null;
  const pendingIdentity = pendingIdentityChange?.identity ?? null;
  // The machine-wide page confirms over the list (scripts design); a project's list keeps its Delete page.
  if (activeDeletion && projectId) return <DeleteJobPage row={activeDeletion} projectName={projectName} busy={busy}
    error={feedback.failed ? feedback.text : null} keep={() => setDeletion(null)} remove={() => void mutate("delete", activeDeletion)} />;
  const status = <>
    {offline && <p role="status" className="nxl-notice">Background job scheduler is offline. Start Nexus to run scheduled jobs.</p>}
    {error && <StatePanel tone="error" title={error} actions={<Button variant="outline" onClick={() => void refresh()}>Retry</Button>} />}
    {feedback.text && !activeDeletion && !candidate && !pendingIdentity && <p role={feedback.failed ? "alert" : "status"} className={feedback.failed ? "nxl-error" : "nxl-notice"}>{feedback.text}</p>}
    {!data && !error && <StatePanel tone="loading" title="Reading jobs…" />}
  </>;
  const emptyTable = (hasOthers: boolean) => filtersActive(jobFilters)
    ? <StatePanel title="No jobs match." actions={<Button variant="outline" onClick={() => setJobFilters(noFilters)}>Clear filters</Button>} />
    : <StatePanel title={hasOthers ? "No project jobs yet." : "No jobs yet."} body="Use New job to schedule a reminder, run a script or start a watcher." />;
  let page: ReactNode;
  if (activeEditor) {
    page = <LoopEditor key={activeEditor === "new" ? "new" : activeEditor.id} row={activeEditor === "new" ? undefined : activeEditor} backend={backend}
      projectId={projectId ?? currentScope ?? undefined} projectName={projectName ?? (currentScope ? scopeLabel(currentScope) : undefined)}
      targets={wakeTargets} targetLabels={targetLabels} startOnSchedule={editorSchedule}
      scheduler={activeEditor === "new" ? data?.scheduler : activeEditor.scheduler}
      canSubmit={activeEditor === "new" ? undefined : () => currentManagedIdsRef.current.has(activeEditor.id)}
      close={() => setEditor(null)} saved={() => { setEditor(null); setVersion(n => n + 1); void refresh(); }} />;
  } else if (candidate) {
    page = <AdoptPage candidate={candidate} labels={targetLabels} owners={owners} busy={busy} error={feedback.failed ? feedback.text : ""}
      cancel={() => setAdoption(null)} adopt={ownerId => void adoptJob(candidate, ownerId)} />;
  } else if (inspected && (projectId || inspector?.full)) {
    const managed = inspected.origin === "managed";
    page = <LoopInspector key={inspected.id} backend={backend} item={inspected} busy={busy} targetLabels={targetLabels}
      projectLabel={managed ? (inspected.project ? (inspected.project === projectId ? projectName || "This project" : scopeLabel(inspected.project)) : undefined) : undefined}
      runUnavailable={offline && managed && inspected.scheduler === "in-process"}
      close={() => (projectId ? closeInspector() : setInspector({ id: inspected.id, logFocus: 0 }))}
      identity={identityFor(inspected)} changeIdentity={scripts.canMutate ? askIdentityChange : undefined}
      logFocus={inspector?.logFocus ?? 0} version={version} openAgent={onOpenAgent}
      notice={feedback.text && !activeDeletion ? feedback.text : undefined}
      adopt={!projectId && !managed ? () => { setFeedback({ text: "", failed: false }); setAdoption(inspected.id); } : undefined}
      edit={() => managed && actions(inspected).edit()}
      schedule={managed ? () => openEditor(inspected, true) : undefined}
      run={() => managed && actions(inspected).run()}
      register={managed ? () => actions(inspected).register() : undefined}
      toggle={() => managed && actions(inspected).toggle()}
      remove={() => managed && actions(inspected).remove()} />;
  } else if (!projectId || library) {
    const tabs = library
      ? <SegmentedTabs ariaLabel="Job scope" value="project" onChange={() => onOpenAllJobs?.()}
        items={[{ id: "all", label: "All jobs" }, { id: "project", label: projectName || "This project" }]} />
      : data ? <SegmentedTabs ariaLabel="Job scope" value={currentScope ?? ""} onChange={id => { setScope(id || null); setJobFilters(noFilters); setInspector(null); }}
        items={[{ id: "", label: "All jobs" }, ...projects.map(id => ({ id, label: scopeLabel(id) }))]} /> : null;
    if (library) {
      page = <DetailPage className="nxj-page" role="main" aria-label="Jobs">
        <ProjectJobLibrary busy={busy} toggle={row => actions(row).toggle()} projectName={projectName} jobs={data ? all : null} targetLabels={targetLabels} tabs={<>{tabs}{status}</>}
          create={() => openEditor("new")} inspect={id => inspect(id)} />
      </DetailPage>;
    } else {
      const tableJobs = currentScope ? loops : loops.filter(row => row.project);
      const globalJobs = currentScope ? [] : loops.filter(row => !row.project);
      const tableShown = filterJobs(tableJobs, jobFilters, targetLabels, attached.byJob);
      const foundShownAll = filterJobs(found, jobFilters, targetLabels, attached.byJob) as LoopCandidate[];
      const globalShownAll = filterJobs(globalJobs, jobFilters, targetLabels, attached.byJob);
      const unattachedShown = currentScope ? [] : filterIdentities(attached.unattached, jobFilters);
      const everyJob = [...tableJobs, ...found, ...globalJobs];
      const hasScripts = everyJob.some(row => row.kind === "script");
      const attentionCount = everyJob.filter(row => jobNeedsAttention(row, attached.byJob)).length
        + (currentScope ? 0 : attached.unattached.filter(identityNeedsAttention).length);
      const nothingShown = tableShown.length + foundShownAll.length + globalShownAll.length + unattachedShown.length === 0;
      const aside = inspected ? <JobAside key={inspected.id} item={inspected} identity={identityFor(inspected)} backend={backend} version={version} busy={busy}
        logFocus={inspector?.logFocus ?? 0} targetLabels={targetLabels} runUnavailable={offline && inspected.origin === "managed" && inspected.scheduler === "in-process"}
        close={closeInspector} history={() => setInspector({ id: inspected.id, logFocus: Date.now(), full: true })}
        run={() => inspected.origin === "managed" && actions(inspected).run()}
        edit={() => inspected.origin === "managed" && actions(inspected).edit()}
        remove={() => inspected.origin === "managed" && actions(inspected).remove()}
        register={() => inspected.origin === "managed" && actions(inspected).register()}
        adopt={inspected.origin === "managed" ? undefined : () => { setFeedback({ text: "", failed: false }); setAdoption(inspected.id); }}
        changeIdentity={scripts.canMutate ? askIdentityChange : undefined} /> : null;
      const rowControls = (job: Job) => job.origin === "managed"
        ? <RowControls row={job} identity={identityFor(job)} busy={busy} identityDisabled={!scripts.canMutate} runUnavailable={offline && job.scheduler === "in-process"}
          actions={actions(job)} openLog={() => inspect(job.id, true)} changeIdentity={askIdentityChange} />
        : null;
      page = <DetailPage className="nxj-page" role="main" aria-label="Jobs" data-inspecting={!!inspected}>
        <PageHeader title={currentScope ? "Job library" : "Jobs"} subtitle={currentScope ? `${scopeLabel(currentScope)} · Scheduled work` : "Workspace · Scheduled work"}
          actions={<>
            <CliToggle open={listCli} toggle={() => setListCli(!listCli)} />
            <Button variant="primary" onClick={() => openEditor("new")}><Plus size={16} aria-hidden="true" />New job</Button>
          </>} />
        {listCli && <CliLine command={scriptsCli("list")} />}
        {tabs}
        {status}
        {data && <>
          <JobFilterBar jobs={everyJob} filters={jobFilters} change={setJobFilters} labels={targetLabels} attentionCount={attentionCount} />
          {scripts.identities === false && hasScripts && <p className="nxj-muted nxj-unavailable" role="status">Script identities: Not available yet on this Nexus.</p>}
          <div ref={workspaceRef} className="nxj-workspace" data-open={!!inspected}>
            <div className="nxj-list">
              {nothingShown ? emptyTable(false)
                : <>
                  {tableShown.length > 0 && <JobTable label="Scheduled jobs" jobs={tableShown} labels={targetLabels} identities={attached.byJob}
                    open={job => inspect(job.id)} empty={null} controls={rowControls} selected={inspected?.id} />}
                  <MachinePanels found={foundShownAll} global={globalShownAll} busy={busy} open={(job, log) => inspect(job.id, log)}
                    identities={attached.byJob} unattached={unattachedShown} changeIdentity={scripts.canMutate ? askIdentityChange : undefined} selected={inspected?.id} controls={rowControls}
                    adopt={job => { setFeedback({ text: "", failed: false }); setAdoption(job.id); }} />
                </>}
            </div>
            {aside}
            <ColumnMotion within={workspaceRef} column=".nxj-aside" open={!!inspected} />
          </div>
        </>}
        {pendingIdentityChange && <IdentityConfirm identity={pendingIdentityChange.identity} busy={busy}
          scheduled={[...attached.byJob.values()].includes(pendingIdentityChange.identity)}
          error={feedback.failed ? feedback.text : ""} keep={() => { setIdentityChange(null); setFeedback({ text: "", failed: false }); }}
          confirm={() => void changeIdentity(pendingIdentityChange)} />}
        {activeDeletion && <ConfirmOverlay title="Delete this job?" busy={busy} close={() => setDeletion(null)} actions={<>
          <Button variant="outline" disabled={busy} onClick={() => setDeletion(null)}>Keep job</Button>
          <Button variant="destructive" disabled={busy} onClick={() => void mutate("delete", activeDeletion)}><Trash2 aria-hidden="true" />{busy ? "Deleting…" : "Delete job"}</Button>
        </>}>
          <p className="nxj-confirm-copy">{humanJobName(activeDeletion)} · {loopSchedule(activeDeletion.schedule)}. The {humanKind(activeDeletion.kind).toLowerCase()} will stop. This cannot be undone.</p>
          {feedback.failed && <p className="lens-dialog-error" role="alert">{feedback.text}</p>}
        </ConfirmOverlay>}
      </DetailPage>;
    }
  } else {
    page = <div className="nxl-split">
      <main className="nxl-main" aria-label="Jobs">
        <div className="nxl-body">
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
              <button type="button" className="nxl-btn nxl-primary" onClick={() => openEditor("new")}><Plus size={15} />New job</button>
            </div>
          </header>
          {status}
          {data && <>
            <LoopKindStrip jobs={filterPool} selected={kind} choose={value => { setKind(value); setFilterFolded({}); }} />
            {(filterPool.length > 0 || hasActiveFilter) && <div className="nxl-filters">
              <input type="search" className="nxl-search" placeholder="Search jobs" aria-label="Search jobs" value={query}
                onChange={event => { setQuery(event.target.value); setFilterFolded({}); }} />
              <AgentFilter agents={agentNames} selected={agent} labels={targetLabels} choose={value => { setAgent(value); setFilterFolded({}); }} />
              {(filterNeedsAttention > 0 || attentionOnly) && <button aria-pressed={attentionOnly} className="nxl-attention-filter" onClick={() => { setAttentionOnly(!attentionOnly); setFilterFolded({}); }}>
                <TriangleAlert size={12} />Needs attention {filterNeedsAttention}</button>}
            </div>}
            {groups.map(({ id, title, rows }) => <LoopGroup key={id} id={`${sectionBaseId}-${id}`} title={title} count={rows.length}
              expanded={!isFolded(id)} onSetFolded={next => setSectionFolded(id, next)} showLabels={firstExpandedSection === id}>
              <ul>{rows.map(row => <ManagedRow targetLabels={targetLabels} key={row.id} row={row} busy={busy} runUnavailable={offline && row.scheduler === "in-process"} selected={false}
                inspect={log => inspect(row.id, log)} actions={actions(row)} />)}</ul>
            </LoopGroup>)}
            {foundShown.length > 0 && <LoopGroup id={`${sectionBaseId}-found`} title="Found on this machine" count={foundShown.length} meta="Ready to adopt"
              expanded={!isFolded("found")} onSetFolded={next => setSectionFolded("found", next)} showLabels={firstExpandedSection === "found"}>
              <ul>{foundShown.map(row => <FoundRow targetLabels={targetLabels} selected={false} key={row.id} row={row} busy={busy} inspect={log => inspect(row.id, log)} />)}</ul>
            </LoopGroup>}
            {noProjectRows && !hasActiveFilter && <div className="nxl-empty"><strong>No jobs for this project.</strong><p>Use New job to schedule a reminder, run a script or start a watcher.</p></div>}
            {globalShownCount > 0 && <LoopGroup id={`${sectionBaseId}-global`} title="Global" count={globalShownCount} meta="Machine-wide"
              expanded={!isFolded("global")} onSetFolded={next => setSectionFolded("global", next)} showLabels={firstExpandedSection === "global"}>
              <ul>
                {globalLoopsShown.map(row => <ManagedRow targetLabels={targetLabels} key={row.id} row={row} busy={busy} runUnavailable={offline && row.scheduler === "in-process"} selected={false}
                  inspect={log => inspect(row.id, log)} actions={actions(row)} />)}
                {globalFoundShown.map(row => <FoundRow targetLabels={targetLabels} selected={false} key={row.id} row={row} busy={busy} inspect={log => inspect(row.id, log)} />)}
              </ul>
            </LoopGroup>}
            {noProjectRows && globalShownCount === 0 && hasActiveFilter && <div className="nxl-empty"><p>{filterPool.length
              ? "No jobs match these filters." : "No jobs found on this machine."}</p>
              <button className="nxl-btn" type="button" onClick={() => {
                setQuery(""); setKind(null); setAgent(undefined); setAttentionOnly(false); setFilterFolded({});
              }}>Clear filters</button>
            </div>}
          </>}
        </div>
      </main>
    </div>;
  }
  return <div className="nxl-shell">
    {page}
    {review && <RegistrationReview row={review} backend={backend}
      current={[...loops, ...globalLoops].find(item => item.id === review.id)}
      cancel={() => setReview(null)} confirm={() => {
        setReview(null);
        void mutate("register", review);
      }} />}
  </div>;
}

const SCRIPT_CHANGED = "The script has changed, please look again.";

type ScriptReview = {
  name: string; path: string; sha256: string; source: string; modified: string;
  editor: LoopRow["created_by"]; creator: LoopRow["created_by"];
};

function RegistrationReview({ row, current, backend, cancel, confirm }: {
  row: LoopRow; current?: LoopRow; backend: LoopsBackend; cancel(): void; confirm(): void;
}) {
  const [script, setScript] = useState<ScriptReview | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void backend.invoke<ScriptReview>("loops_review_registration", { loopId: row.id }).then(result => {
      if (!active) return;
      if (!result?.path || !result.source || !result.sha256 || result.sha256 !== row.program_sha256) {
        setError(SCRIPT_CHANGED);
      } else setScript(result);
    }, () => { if (active) setError(SCRIPT_CHANGED); });
    return () => { active = false; };
  }, [backend, row]);
  const warning = !current || current.program_sha256 !== row.program_sha256
    || current.authority !== "plain" ? SCRIPT_CHANGED : error;
  const author = script?.editor ?? script?.creator;
  const by = author?.kind === "person" ? "You" : humanDisplayName(author?.name, "Not recorded", author?.id);
  return <ConfirmOverlay title={`Register ${row.name}?`} busy={false} close={cancel} actions={<>
    <Button variant="outline" onClick={cancel}>Cancel</Button>
    <Button variant="primary" disabled={!script || !!warning} onClick={confirm}>Confirm registration</Button>
  </>}>
    {warning ? <p role="alert" className="lens-dialog-error">{warning}</p>
      : !script ? <p role="status">Reading the script…</p>
      : <div className="nxj-confirm-copy nxj-registration">
        <p>This job will be able to act for you in Nexus. It can read your conversations, send messages and change settings with your permissions.</p>
        <p>{script.editor ? "Last saved by" : "Created by"} <strong>{by}</strong></p>
        <p>Script modified <time dateTime={script.modified}>{new Date(script.modified).toLocaleString()}</time></p>
        <p><code>{script.path}</code></p>
        <Button variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Close script" : "Open script"}
        </Button>
        {expanded && <pre className="nxj-output" tabIndex={0}>{script.source}</pre>}
      </div>}
  </ConfirmOverlay>;
}

/** Delete job: the job's name and consequence, its row, Keep or Delete. */
function DeleteJobPage({ row, projectName, busy, error, keep, remove }: {
  row: LoopRow; projectName?: string; busy: boolean; error: string | null; keep(): void; remove(): void;
}) {
  const kind = humanKind(row.kind).toLowerCase();
  const schedule = loopSchedule(row.schedule);
  const cadence = /^every day\b/i.test(schedule) ? "daily " : "";
  const status = row.enabled === null ? "Unknown" : row.enabled ? "On" : "Paused";
  return <DetailPage width="narrow" data-testid="nexus-delete-job" role="region" aria-label="Delete job">
    <PageHeader title={`Delete ${humanJobName(row)}?`} subtitle={`The ${cadence}${kind} will stop. This cannot be undone.`} />
    <Panel title={`Scheduled ${kind}`}>
      <ListRow leading={<KindMark kind={row.kind} />} title={humanJobName(row)}
        subtitle={[projectName, schedule].filter(Boolean).join(" · ")}
        trailing={<StatusPill tone={row.enabled ? "good" : "default"}>{status}</StatusPill>} />
    </Panel>
    {error && <p className="nx-page-error" role="alert">{error}</p>}
    <div className="nx-page-actions">
      <Button variant="outline" disabled={busy} onClick={keep}>Keep job</Button>
      <Button variant="destructive" disabled={busy} onClick={remove}><Trash2 aria-hidden="true" />{busy ? "Deleting…" : "Delete job"}</Button>
    </div>
  </DetailPage>;
}

/** Adopt into Nexus: the found job's existing schedule, its owner, and the adopt step. */
function AdoptPage({ candidate, labels, owners, busy, error, cancel, adopt }: {
  candidate: LoopCandidate; labels?: ReadonlyMap<string, string>; owners: readonly { agentId: string; name: string }[];
  busy: boolean; error: string; cancel(): void; adopt(ownerId: string | null): void;
}) {
  const owner = humanOwner(candidate, labels);
  // "" keeps the job's current owner; any other value is an exact agent id.
  const current = candidate.owner_kind === "agent" && candidate.owner_id && owners.some(o => o.agentId === candidate.owner_id)
    ? candidate.owner_id : "";
  const [ownerId, setOwnerId] = useState(current);
  return <DetailPage width="narrow" className="nxj-page nxj-adopt" role="region" aria-label="Adopt into Nexus">
    <PageHeader title="Adopt into Nexus" subtitle={`${humanJobName(candidate)} · Found on this machine`} />
    <Panel title="Existing schedule">
      <KeyValueRow label="Type">{humanKind(candidate.kind)}</KeyValueRow>
      <KeyValueRow label="When">{loopSchedule(candidate.schedule)}</KeyValueRow>
      <KeyValueRow label="Source">This machine</KeyValueRow>
      <div className="nxj-form">
        <FormField label="Owner">
          <Select value={ownerId} disabled={busy} aria-invalid={error ? true : undefined}
            aria-describedby={error ? "nxj-adopt-owner-error" : undefined} onChange={e => setOwnerId(e.currentTarget.value)}>
            {!current && <option value="">{owner}</option>}
            {owners.map(o => <option key={o.agentId} value={o.agentId}>{o.name}</option>)}
          </Select>
        </FormField>
        <small className="nxj-muted">Adopting this job makes its schedule editable from Nexus.</small>
        {error && <p id="nxj-adopt-owner-error" className="nxl-error" role="alert">{error}</p>}
      </div>
    </Panel>
    <div className="nxj-buttons">
      <Button variant="outline" disabled={busy} onClick={cancel}>Cancel</Button>
      <Button variant="primary" disabled={busy} onClick={() => adopt(ownerId || null)}><Check size={15} aria-hidden="true" />{busy ? "Adopting…" : "Adopt job"}</Button>
    </div>
  </DetailPage>;
}
