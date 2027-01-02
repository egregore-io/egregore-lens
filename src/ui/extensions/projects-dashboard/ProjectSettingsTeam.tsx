import { WorkWord } from "@/ui/design/motion/WorkWord";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  AlertTriangle,
  BookOpen,
  Globe,
  History,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Identicon } from "@/ui/design/primitives/display";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import {
  JOB_ROLE_COLORS,
  JOB_ROLE_ICONS,
  JobRoleIcon,
  isJobRoleColorToken,
  isJobRoleIconId,
  jobRoleColorVar,
  type JobRoleColorToken,
  type JobRoleIconId,
} from "@/ui/design/patterns/badges/jobRoleVisuals";
import { OneOf, RowButton, SettingLine, TextField } from "@/ui/design/patterns/settingRows";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  BASE_SKILL,
  bootLine,
  jobInfo,
  openFileInApp,
  putBackTeamRole,
  readProjectRolePolicy,
  readTeamRoles,
  readTeamRulesFile,
  resetTeamRoleToLibrary,
  resolveEffectiveProjectMemberRole,
  resolveProjectJobRole,
  roleSkillFile,
  saveProjectRolePolicy,
  saveTeamRoles,
  takeOutTeamRole,
  useRoleAgentDriver,
  type JobRoleDefinition,
  type ProjectJobRow,
  type ProjectRolePolicy,
  type ProjectRoleSetup,
  type ProjectRolesState,
  type ResolvedTeamRole,
  type RoleAgentDriver,
  type RoleJob,
  type RoleJobKind,
  type RoleJobRun,
  type RoleSkillEntry,
  type RoleSwitchLocalCommit,
  type TeamRoleDelta,
  type TeamRolesDocument,
} from "@/ui/extensions/host";
import { useProjectLinkedFleetAndLinks } from "./useProjectLinkedFleet";
import { rolesAgentsFromFleet } from "./roles/ProjectRolesTab";
import { RoleMenu, SwitchDialog, type RolesAgent, type SwitchAsk } from "./roles/RolesAgents";
import { BootLine } from "./roles/RoleParts";
import { SkillFileHistory, useProjectSkillFile } from "./roles/SkillFilePanel";
import { TeamRulesPanel } from "./roles/TeamRulesPanel";
import { BASE_SKILL_STARTING_TEXT, relativeTime, roleSkillStartingText } from "./roles/rolesFormat";
import { ClosePolicy } from "./ProjectPolicies";

type SkillLibrary =
  | { state: "loading" }
  | { state: "ready"; skills: readonly RoleSkillEntry[] }
  | { state: "unavailable"; reason: string };

type DefaultHolderField = "pm" | "reviewer" | "merger";

const DEFAULT_HOLDER_META: Readonly<Record<string, { field: DefaultHolderField; label: string }>> = {
  pm: { field: "pm", label: "Hears of what is stuck" },
  reviewer: { field: "reviewer", label: "Named on every new ticket" },
  integrator: { field: "merger", label: "Merges what has passed" },
};

const BUILTIN_CATALOGUE: readonly { id: string; label: string; icon: JobRoleIconId; color: JobRoleColorToken; summary: string }[] = [
  { id: "pm", label: "PM", icon: "compass", color: "amber", summary: "Hands out the work and answers for the plan." },
  { id: "designer", label: "Designer", icon: "palette", color: "pink", summary: "Draws first, builds after a yes." },
  { id: "builder-backend", label: "Builder backend", icon: "server", color: "blue", summary: "Builds backend changes on a branch of their own." },
  { id: "builder-ui", label: "Builder UI", icon: "layout", color: "indigo", summary: "Builds interface changes on a branch of their own." },
  { id: "reviewer", label: "Reviewer", icon: "shield-check", color: "purple", summary: "Checks the code and the builder's change document, edits where needed, and passes or stops it." },
  { id: "evaluator", label: "Evaluator", icon: "gauge", color: "green", summary: "Tests behaviour and checks quality before release." },
  { id: "integrator", label: "Integrator", icon: "git-merge", color: "orange", summary: "Brings passed changes into main and nothing else." },
  { id: "researcher", label: "Researcher", icon: "search", color: "red", summary: "Finds out, with sources, and says what is not known." },
  { id: "assistant", label: "Assistant", icon: "sparkles", color: "neutral", summary: "Helps across project work as asked." },
];

const DIFFERENCE_LABELS: Readonly<Record<string, string>> = {
  label: "name",
  summary: "description",
  icon: "icon",
  color: "colour",
  skills: "skills",
  disabledSkills: "skills",
  tools: "tools",
  mcpServers: "MCP servers",
  jobs: "jobs",
  guide: "project guide",
};

function safeIcon(raw: string): JobRoleIconId {
  return isJobRoleIconId(raw) ? raw : "tag";
}

function safeColor(raw: string): JobRoleColorToken {
  return isJobRoleColorToken(raw) ? raw : "neutral";
}

function toJobRoleDefinition(role: ResolvedTeamRole): JobRoleDefinition {
  return {
    id: role.id,
    label: role.label,
    icon: safeIcon(role.icon),
    color: safeColor(role.color),
  };
}

function formatDifferenceList(differences: readonly string[]): string {
  const words: string[] = [];
  for (const key of differences) {
    const word = DIFFERENCE_LABELS[key] ?? key;
    if (!words.includes(word)) words.push(word);
  }
  return words.join(", ");
}

function useSkillLibrary(driver: RoleAgentDriver | null): SkillLibrary {
  const [library, setLibrary] = useState<SkillLibrary>({ state: "loading" });
  useEffect(() => {
    if (!driver?.listSkills) {
      setLibrary({ state: "unavailable", reason: "Skill library is read through the Nexus plugin." });
      return;
    }
    let live = true;
    setLibrary({ state: "loading" });
    driver.listSkills().then(
      (skills) => {
        if (live) setLibrary({ state: "ready", skills });
      },
      (error) => {
        if (live) {
          setLibrary({
            state: "unavailable",
            reason: humanErrorMessage(error, "Could not read this machine's skills."),
          });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [driver]);
  return library;
}

function useProjectJobRows(driver: RoleAgentDriver | null, projectId: string, agentNames: readonly string[]) {
  const [rows, setRows] = useState<readonly ProjectJobRow[] | null>(null);
  const key = agentNames.join("\u0000");
  useEffect(() => {
    if (!driver?.listProjectJobs) {
      setRows(null);
      return;
    }
    let live = true;
    driver.listProjectJobs(projectId, key ? key.split("\u0000") : []).then(
      (next) => {
        if (live) setRows(next);
      },
      () => {
        if (live) setRows(null);
      },
    );
    return () => {
      live = false;
    };
  }, [driver, projectId, key]);
  return rows;
}

function SkillChip({
  name,
  description,
  changed,
  locked,
  onRemove,
}: {
  name: string;
  description: string;
  changed?: boolean;
  locked?: boolean;
  onRemove?: () => void;
}) {
  return (
    <span className="ps-chip" data-changed={changed || undefined}>
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="ps-chip-link">
            <BookOpen size={13} aria-hidden="true" />
            <span>{name}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="ps-chip-pop" aria-label={name}>
          <b>{name}</b>
          <p>{description || (locked ? "Always loaded in this project." : "Preloaded skill.")}</p>
          <small>{locked ? "Always loaded" : changed ? "Added in this project" : "From the role"}</small>
        </PopoverContent>
      </Popover>
      {onRemove && !locked ? (
        <button
          type="button"
          className="ps-chip-cut"
          aria-label={`Take ${name} out`}
          title={`Stop preloading ${name}`}
          onClick={onRemove}
        >
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

function onTeamMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
  );
  if (items.length === 0) return;
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "ArrowDown") {
    event.preventDefault();
    items[(current + 1 + items.length) % items.length]?.focus();
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    items[(current - 1 + items.length) % items.length]?.focus();
  } else if (event.key === "Home") {
    event.preventDefault();
    items[0]?.focus();
  } else if (event.key === "End") {
    event.preventDefault();
    items[items.length - 1]?.focus();
  }
}

function SkillAddMenu({
  library,
  have,
  onAdd,
}: {
  library: SkillLibrary;
  have: readonly string[];
  onAdd: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const left = library.state === "ready" ? library.skills.filter((skill) => !have.includes(skill.name)) : [];

  const submitTyped = (event: FormEvent) => {
    event.preventDefault();
    const clean = typed.trim();
    if (!clean || have.includes(clean)) return;
    onAdd(clean);
    setTyped("");
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <RowButton kind="quiet">
          <Plus size={14} aria-hidden="true" />
          Add
        </RowButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="ps-team-pop" aria-label="Add skill">
        <div className="ps-team-pop-title">Preload a skill</div>
        {library.state === "loading" ? (
          <p className="ps-team-pop-note">Reading skills…</p>
        ) : library.state === "unavailable" ? (
          <p className="ps-team-pop-note">{library.reason}</p>
        ) : left.length === 0 ? (
          <p className="ps-team-pop-note">Every known skill is already listed.</p>
        ) : (
          <div className="ps-team-pop-list" role="menu" onKeyDown={onTeamMenuKeyDown}>
            {left.map((skill) => (
              <button
                key={skill.name}
                type="button"
                role="menuitem"
                className="ps-team-pop-row"
                title={skill.description}
                onClick={() => {
                  onAdd(skill.name);
                  setOpen(false);
                }}
              >
                <span>{skill.name}</span>
                {skill.description ? <small>{skill.description}</small> : null}
              </button>
            ))}
          </div>
        )}
        <form className="ps-team-pop-form" onSubmit={submitTyped}>
          <TextField
            aria-label="Skill name"
            placeholder="or type a skill name"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
          <RowButton type="submit" disabled={!typed.trim()}>
            Add
          </RowButton>
        </form>
      </PopoverContent>
    </Popover>
  );
}

function JobAddMenu({
  roleLabel,
  catalogue,
  linked,
  onLink,
  onCreate,
}: {
  roleLabel: string;
  catalogue: readonly RoleJob[];
  linked: readonly string[];
  onLink: (name: string) => void;
  onCreate: (job: { name: string; kind: RoleJobKind; when: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<RoleJobKind>("routine");
  const [when, setWhen] = useState("");
  const [error, setError] = useState<string | null>(null);
  const left = catalogue.filter((job) => !linked.includes(job.name));

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setCreating(false);
      setError(null);
    }
  };

  const submitCreate = (event: FormEvent) => {
    event.preventDefault();
    const clean = name.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(clean)) {
      setError("Use lowercase letters, numbers, and hyphens.");
      return;
    }
    onCreate({ name: clean, kind, when: when.trim() });
    setName("");
    setWhen("");
    onOpenChange(false);
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <RowButton kind="quiet">
          <Plus size={14} aria-hidden="true" />
          Add a job
        </RowButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="ps-team-pop" aria-label={creating ? `Create a job for ${roleLabel}` : "Add a job"}>
        {creating ? (
          <form className="ps-team-job-form" onSubmit={submitCreate}>
            <div className="ps-team-pop-title">Create a job for {roleLabel}</div>
            <TextField
              aria-label="Job name"
              placeholder="name, e.g. check-open-prs"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (error) setError(null);
              }}
            />
            <div className="ps-team-seg" role="radiogroup" aria-label="Kind">
              {(["routine", "notice"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={kind === option}
                  onClick={() => setKind(option)}
                >
                  {option === "notice" ? "Notice" : "Routine"}
                </button>
              ))}
            </div>
            <TextField
              aria-label={kind === "notice" ? "Trigger" : "Schedule"}
              placeholder={kind === "notice" ? "when it fires" : "how often it runs"}
              value={when}
              onChange={(event) => setWhen(event.target.value)}
            />
            {error ? <p className="ps-team-error" role="alert">{error}</p> : null}
            <div className="ps-team-pop-foot">
              <RowButton kind="quiet" type="button" onClick={() => setCreating(false)}>
                Back
              </RowButton>
              <RowButton kind="key" type="submit">
                Create
              </RowButton>
            </div>
          </form>
        ) : (
          <>
            <div className="ps-team-pop-title">Add from Jobs</div>
            {left.length === 0 ? (
              <p className="ps-team-pop-note">No other jobs in this project.</p>
            ) : (
              <div className="ps-team-pop-list" role="menu" onKeyDown={onTeamMenuKeyDown}>
                {left.map((job) => (
                  <button
                    key={job.name}
                    type="button"
                    role="menuitem"
                    className="ps-team-pop-row"
                    onClick={() => {
                      onLink(job.name);
                      onOpenChange(false);
                    }}
                  >
                    <span>{job.name}</span>
                    {job.when ? <small>{job.when}</small> : null}
                  </button>
                ))}
              </div>
            )}
            <hr className="ps-team-pop-sep" />
            <button type="button" className="ps-team-pop-row" onClick={() => setCreating(true)}>
              <span>Create a job…</span>
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function GuideSection({
  projectId,
  skillName,
  defaultBody,
  heading,
  subtitle,
  placeholder,
  compact,
  afterNote,
  onSaved,
}: {
  projectId: string;
  skillName: string;
  defaultBody: string;
  heading: string;
  subtitle: string;
  placeholder: string;
  compact?: boolean;
  afterNote?: string;
  onSaved?: () => void;
}) {
  const skill = useProjectSkillFile(projectId, skillName, defaultBody);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const loadedBody = skill.file?.exists ? skill.file.body : compact ? "" : defaultBody;

  useEffect(() => {
    setDraft(loadedBody);
    setDirty(false);
  }, [loadedBody, projectId, skillName]);

  const commit = async () => {
    if (!dirty || skill.saving || !skill.file) return;
    const ok = await skill.save(draft);
    if (ok) {
      setDirty(false);
      onSaved?.();
    }
  };

  const versionLabel = skill.latest
    ? `Version ${skill.latest.seq}, changed by ${skill.latest.by} ${relativeTime(skill.latest.at)}`
    : subtitle;

  return (
    <div className="ps-ln">
      <div className="ps-hd">
        <h3>
          {heading}
          {skill.latest ? (
            <button
              type="button"
              className="ps-ver-btn"
              aria-pressed={skill.historyOpen}
              onClick={skill.toggleHistory}
            >
              <History size={12} aria-hidden="true" />
              {versionLabel}
            </button>
          ) : (
            <small>{subtitle}</small>
          )}
        </h3>
        {skill.file?.path ? (
          <RowButton onClick={() => openFileInApp(skill.file!.path)}>
            <Pencil size={14} aria-hidden="true" />
            Open in editor
          </RowButton>
        ) : null}
      </div>

      {skill.historyOpen && skill.file ? <SkillFileHistory skill={skill} /> : null}

      {skill.load.state === "error" ? (
        <div className="ps-team-inline-err">
          <p className="ps-team-error" role="alert">{skill.load.message}</p>
          <RowButton onClick={skill.refresh}>Try again</RowButton>
        </div>
      ) : (
        <>
          <textarea
            className={`ps-team-textarea${compact ? " is-sm" : ""}`}
            aria-label={heading}
            placeholder={placeholder}
            value={draft}
            disabled={skill.load.state === "loading" || skill.saving}
            onChange={(event) => {
              setDraft(event.target.value);
              setDirty(true);
            }}
            onBlur={() => void commit()}
          />
          {dirty ? (
            <div className="ps-team-save-row">
              <RowButton
                kind="quiet"
                disabled={skill.saving}
                onClick={() => {
                  setDraft(loadedBody);
                  setDirty(false);
                }}
              >
                Undo
              </RowButton>
              <RowButton kind="key" disabled={skill.saving} onClick={() => void commit()}>
                <WorkWord busy={skill.saving} failed={skill.saveError} words={["Save", "Saving…", "Saved"]} />
              </RowButton>
            </div>
          ) : null}
          {skill.saveError ? (
            <p className="ps-team-error" role="alert">{skill.saveError}</p>
          ) : null}
        </>
      )}
      {afterNote ? <p className="lens-rows-after ps-team-after">{afterNote}</p> : null}
    </div>
  );
}

/**
 * The unfolding Team panel inside Project Settings.
 * Built strictly on team-roles.json differences (one effective source of truth;
 * legacy roles.json is never mutated), project role policies for default
 * holders, and real skill files on disk for project guides.
 */
export function ProjectSettingsTeam({
  projectId,
  projectName,
  board,
  onOpenMember,
  onOpenTeamRoster,
  onRoleCountChange,
  onStatus,
}: {
  projectId: string;
  projectName: string;
  board: boolean;
  onOpenMember: (agentId: string, tab?: "role" | "access" | "work") => void;
  onOpenTeamRoster: () => void;
  onRoleCountChange?: (count: number) => void;
  onStatus?: (message: string, bad?: boolean) => void;
}) {
  const fleet = useProjectLinkedFleetAndLinks(projectId);
  const driver = useRoleAgentDriver();

  const [teamDoc, setTeamDoc] = useState<TeamRolesDocument | null>(null);
  const [gatewayMemberRoles, setGatewayMemberRoles] = useState<Record<string, string | null>>({});
  const [gatewayMembersSynced, setGatewayMembersSynced] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<ProjectRolePolicy | null>(null);
  const [teamRulesPath, setTeamRulesPath] = useState<string | null>(null);
  const [teamRulesExpanded, setTeamRulesExpanded] = useState(false);
  const [selectedId, setSelectedId] = useState<string>("all");
  const [showBin, setShowBin] = useState(false);
  const [addingRole, setAddingRole] = useState(false);
  const [newRoleName, setNewRoleName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [switchAsk, setSwitchAsk] = useState<SwitchAsk | null>(null);
  const [undoTakenOut, setUndoTakenOut] = useState<{ roleId: string; label: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const activeProjectRef = useRef(projectId);
  activeProjectRef.current = projectId;
  const teamDocRef = useRef<TeamRolesDocument | null>(null);
  teamDocRef.current = teamDoc;
  const switchSyncWarningRef = useRef<string | null>(null);

  const loadTeamDoc = useCallback(async () => {
    const target = projectId;
    try {
      const next = await readTeamRoles(target);
      if (activeProjectRef.current !== target) return;
      setTeamDoc(next);
      setDocError(null);
    } catch (error) {
      if (activeProjectRef.current !== target) return;
      setDocError(humanErrorMessage(error, "Could not load this project's team roles."));
    }
  }, [projectId]);

  useEffect(() => {
    setSelectedId("all");
    setShowBin(false);
    setUndoTakenOut(null);
    setRenaming(false);
    setTeamDoc(null);
    setGatewayMemberRoles({});
    setGatewayMembersSynced(false);
    setPolicy(null);
    void loadTeamDoc();

    let live = true;
    void Promise.resolve()
      .then(() => readProjectRolePolicy(projectId))
      .then(
        (next) => {
          if (live && activeProjectRef.current === projectId) setPolicy(next);
        },
        () => undefined,
      );
    void Promise.resolve()
      .then(() => readTeamRulesFile())
      .then(
        (file) => {
          if (live && file?.path) setTeamRulesPath(file.path);
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [projectId, loadTeamDoc]);

  const refreshGatewayMemberRoles = useCallback(async () => {
    if (!driver?.readAgentConfig || !projectId) return;
    const target = projectId;
    try {
      const read = await driver.readAgentConfig({ project: target });
      if (read.projectMembers === undefined || activeProjectRef.current !== target) return;
      const rawMembers = read.projectMembers[target] ?? {};
      const next: Record<string, string | null> = {};
      for (const [aid, entry] of Object.entries(rawMembers)) {
        const cleanAid = aid.trim();
        if (!cleanAid || !entry || typeof entry !== "object") continue;
        const rid = typeof entry.roleId === "string" && entry.roleId.trim() ? entry.roleId.trim() : null;
        next[cleanAid] = rid;
      }
      setGatewayMemberRoles(next);
      setGatewayMembersSynced(true);
    } catch {
      // Leave prior snapshot intact when gateway is unreachable.
    }
  }, [driver, projectId]);

  useEffect(() => {
    void refreshGatewayMemberRoles();
  }, [refreshGatewayMemberRoles]);

  const effectiveRolesState = useMemo<ProjectRolesState>(() => {
    const roles: Record<string, ProjectRoleSetup> = {};
    for (const role of teamDoc?.resolvedRoles ?? []) {
      const disabled = new Set(role.disabledJobs);
      const disabledSkills = role.bundle.disabledSkills ?? [];
      const mcpServers = role.bundle.mcpServers as ProjectRoleSetup["mcpServers"] | undefined;
      const hubGrants = role.bundle.hubGrants;
      roles[role.id] = {
        skills: [...role.bundle.skills],
        ...(disabledSkills.length > 0 ? { disabledSkills: [...disabledSkills] } : {}),
        ...(mcpServers && Object.keys(mcpServers).length > 0 ? { mcpServers: { ...mcpServers } } : {}),
        ...(hubGrants && Object.keys(hubGrants).length > 0 ? { hubGrants: { ...hubGrants } } : {}),
        jobs: role.bundle.jobs.filter((job) => !disabled.has(job.name)),
      };
    }
    return {
      baseSkills: teamDoc?.effectiveBaseSkills ?? [],
      roles,
      jobs: teamDoc?.jobs ?? [],
      changes: teamDoc?.changes ?? [],
      memberRoles: gatewayMembersSynced
        ? gatewayMemberRoles
        : { ...(teamDoc?.memberRoles ?? {}), ...gatewayMemberRoles },
    };
  }, [gatewayMemberRoles, gatewayMembersSynced, teamDoc]);

  const agents = useMemo(() => {
    const base = rolesAgentsFromFleet(fleet.members, fleet.links, effectiveRolesState);
    return base.map((agent) => {
      const eff = resolveEffectiveProjectMemberRole(effectiveRolesState, agent.agentId, agent.jobRole);
      return eff.memberPresent
        ? { ...agent, jobRole: eff.effectiveRoleId, memberPresent: true }
        : { ...agent, jobRole: eff.effectiveRoleId, memberPresent: agent.memberPresent ?? false };
    });
  }, [fleet.members, fleet.links, effectiveRolesState]);

  const resolvedRoles: readonly ResolvedTeamRole[] = useMemo(
    () => teamDoc?.resolvedRoles ?? [],
    [teamDoc],
  );

  useEffect(() => {
    onRoleCountChange?.(resolvedRoles.length);
  }, [onRoleCountChange, resolvedRoles.length]);

  const roleDefs = useMemo(() => resolvedRoles.map(toJobRoleDefinition), [resolvedRoles]);

  const roleOf = useCallback(
    (agent: RolesAgent): JobRoleDefinition | null => {
      const resolved = resolveProjectJobRole(projectId, agent.jobRole, { roles: roleDefs });
      return resolved && !resolved.custom ? roleDefs.find((r) => r.id === resolved.id) ?? null : null;
    },
    [projectId, roleDefs],
  );

  const holdersOf = useCallback(
    (roleId: string) => agents.filter((agent) => roleOf(agent)?.id === roleId),
    [agents, roleOf],
  );

  const unassignedAgents = useMemo(() => agents.filter((agent) => !roleOf(agent)), [agents, roleOf]);
  const library = useSkillLibrary(driver);
  const jobRows = useProjectJobRows(driver, projectId, agents.map((a) => a.name));

  const catalogue = useMemo<RoleJob[]>(() => {
    const out: RoleJob[] = [...(teamDoc?.jobs ?? [])];
    for (const row of jobRows ?? []) {
      if (!out.some((job) => job.name === row.name)) {
        out.push({ name: row.name, kind: row.kind, when: row.when, summary: row.summary });
      }
    }
    return out;
  }, [jobRows, teamDoc?.jobs]);

  const ownJobsOf = (agent: RolesAgent) =>
    (jobRows ?? []).filter((row) => row.target === agent.name).map((row) => row.name);

  const selectedRole = selectedId === "all" ? null : resolvedRoles.find((r) => r.id === selectedId) ?? null;

  useEffect(() => {
    if (teamDoc && selectedId !== "all" && !selectedRole) setSelectedId("all");
  }, [teamDoc, selectedId, selectedRole]);

  const describeSkill = (name: string) =>
    library.state === "ready" ? library.skills.find((s) => s.name === name)?.description ?? "" : "";

  const reportError = (error: unknown, fallback: string) => {
    onStatus?.(humanErrorMessage(error, fallback), true);
  };

  const applyTeamSave = async (patch: Parameters<typeof saveTeamRoles>[0]) => {
    const current = teamDocRef.current;
    if (!current || saving) return null;
    setSaving(true);
    try {
      const next = await saveTeamRoles({
        ...patch,
        projectId,
        expectedRevision: patch.expectedRevision ?? current.revision,
      });
      if (activeProjectRef.current === projectId) {
        teamDocRef.current = next;
        setTeamDoc(next);
      }
      return next;
    } catch (error) {
      reportError(error, "Could not save team role changes. Refresh and try again.");
      return null;
    } finally {
      setSaving(false);
    }
  };

  const updateRoleDelta = async (role: ResolvedTeamRole, mutate: (current: TeamRoleDelta) => TeamRoleDelta) => {
    if (!teamDoc) return;
    const prev: TeamRoleDelta = teamDoc.roleDeltas[role.id] ?? { source: role.source };
    const nextDelta = mutate(prev);
    const nextDeltas = { ...teamDoc.roleDeltas, [role.id]: nextDelta };
    await applyTeamSave({ projectId, roles: nextDeltas });
  };

  const handleBaseSkillAdd = async (name: string) => {
    if (!teamDoc) return;
    const nextAdd = teamDoc.base.skillsAdd.includes(name)
      ? teamDoc.base.skillsAdd
      : [...teamDoc.base.skillsAdd, name];
    const nextRemove = teamDoc.base.skillsRemove.filter((s) => s !== name);
    await applyTeamSave({ projectId, base: { skillsAdd: nextAdd, skillsRemove: nextRemove } });
  };

  const handleBaseSkillRemove = async (name: string) => {
    if (!teamDoc) return;
    const nextAdd = teamDoc.base.skillsAdd.filter((s) => s !== name);
    const nextRemove = teamDoc.base.skillsRemove.includes(name)
      ? teamDoc.base.skillsRemove
      : [...teamDoc.base.skillsRemove, name];
    await applyTeamSave({ projectId, base: { skillsAdd: nextAdd, skillsRemove: nextRemove } });
  };

  const handleRoleSkillAdd = async (role: ResolvedTeamRole, name: string) => {
    await updateRoleDelta(role, (prev) => ({
      ...prev,
      skillsAdd: [...new Set([...(prev.skillsAdd ?? []), name])],
      skillsRemove: (prev.skillsRemove ?? []).filter((s) => s !== name),
    }));
  };

  const handleRoleSkillRemove = async (role: ResolvedTeamRole, name: string) => {
    await updateRoleDelta(role, (prev) => ({
      ...prev,
      skillsAdd: (prev.skillsAdd ?? []).filter((s) => s !== name),
      skillsRemove: [...new Set([...(prev.skillsRemove ?? []), name])],
    }));
  };

  const handleRoleLookChange = async (
    role: ResolvedTeamRole,
    patch: { label?: string; icon?: JobRoleIconId; color?: JobRoleColorToken },
  ) => {
    await updateRoleDelta(role, (prev) => ({
      ...prev,
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
    }));
  };

  const handleResetToLibrary = async (role: ResolvedTeamRole) => {
    if (!teamDoc || saving) return;
    setSaving(true);
    try {
      const next = await resetTeamRoleToLibrary(projectId, role.id, teamDoc.revision);
      if (activeProjectRef.current === projectId) {
        teamDocRef.current = next;
        setTeamDoc(next);
        onStatus?.(`${role.label} now matches the library.`);
      }
    } catch (error) {
      reportError(error, "Could not reset this role to the library.");
    } finally {
      setSaving(false);
    }
  };

  const saveTeamMemberOverlay = useCallback(
    async (
      mutate: (current: TeamRolesDocument) => {
        memberRoles: Record<string, string | null>;
        changes?: TeamRolesDocument["changes"];
      },
    ): Promise<{ ok: true; doc: TeamRolesDocument } | { ok: false; error: unknown }> => {
      const target = projectId;
      const attempt = async (doc: TeamRolesDocument) => {
        const patch = mutate(doc);
        const saved = await saveTeamRoles({
          projectId: target,
          memberRoles: patch.memberRoles,
          ...(patch.changes ? { changes: patch.changes } : {}),
          expectedRevision: doc.revision,
        });
        if (activeProjectRef.current === target) {
          teamDocRef.current = saved;
          setTeamDoc(saved);
        }
        return saved;
      };
      try {
        const current = teamDocRef.current ?? (await readTeamRoles(target));
        if (!current) return { ok: false, error: new Error("Team roles could not be loaded.") };
        const saved = await attempt(current);
        return { ok: true, doc: saved };
      } catch (firstError) {
        try {
          const fresh = await readTeamRoles(target);
          if (!fresh) return { ok: false, error: firstError };
          if (activeProjectRef.current === target) {
            teamDocRef.current = fresh;
            setTeamDoc(fresh);
          }
          const saved = await attempt(fresh);
          return { ok: true, doc: saved };
        } catch (retryError) {
          return { ok: false, error: retryError ?? firstError };
        }
      }
    },
    [projectId],
  );

  const handleTakeOut = async (role: ResolvedTeamRole) => {
    if (!teamDoc || saving) return;
    const held = holdersOf(role.id);
    setSaving(true);
    let afterTakeOut: TeamRolesDocument | null = null;
    try {
      afterTakeOut = await takeOutTeamRole(projectId, role.id, teamDoc.revision);
      if (activeProjectRef.current === projectId) {
        teamDocRef.current = afterTakeOut;
        setTeamDoc(afterTakeOut);
      }
    } catch (error) {
      reportError(error, "Could not take this role out of the project.");
      setSaving(false);
      return;
    } finally {
      setSaving(false);
    }

    setSelectedId("all");
    setUndoTakenOut({ roleId: role.id, label: role.label });

    const clearedIds: string[] = [];
    const failedAgents: string[] = [];
    if (held.length > 0) {
      if (!driver) {
        for (const agent of held) failedAgents.push(agent.name);
      } else {
        await Promise.allSettled(
          held.map(async (agent) => {
            if (!agent.gatewayUrl) {
              failedAgents.push(agent.name);
              return;
            }
            try {
              await driver.setJobRole(
                { agentId: agent.agentId, name: agent.name, gatewayUrl: agent.gatewayUrl },
                null,
                {
                  expected: agent.jobRole,
                  projectId,
                  expectedMemberPresent: agent.memberPresent ?? false,
                },
              );
              clearedIds.push(agent.agentId);
            } catch {
              failedAgents.push(agent.name);
            }
          }),
        );
      }
    }

    let syncError: unknown = null;
    if (clearedIds.length > 0 && activeProjectRef.current === projectId) {
      setGatewayMemberRoles((prev) => {
        const next = { ...prev };
        for (const aid of clearedIds) next[aid] = null;
        return next;
      });
      const syncResult = await saveTeamMemberOverlay((doc) => {
        const nextMembers = { ...doc.memberRoles };
        for (const aid of clearedIds) nextMembers[aid] = null;
        return { memberRoles: nextMembers };
      });
      if (!syncResult.ok) syncError = syncResult.error;
    }

    if (failedAgents.length > 0 || syncError) {
      void refreshGatewayMemberRoles();
      void loadTeamDoc();
      const parts: string[] = [`${role.label} taken out of ${projectName}.`];
      if (failedAgents.length > 0) {
        parts.push(`Could not clear the role on Gateway for ${failedAgents.join(", ")}.`);
      }
      if (syncError) {
        parts.push(humanErrorMessage(syncError, "Could not save cleared member roles to this project."));
      }
      onStatus?.(parts.join(" "), true);
      return;
    }
    onStatus?.(`${role.label} taken out of ${projectName}.`);
  };

  const handlePutBack = async (roleId: string, label?: string) => {
    if (!teamDoc || saving) return;
    setSaving(true);
    try {
      const next = await putBackTeamRole(projectId, roleId, teamDoc.revision);
      if (activeProjectRef.current === projectId) {
        teamDocRef.current = next;
        setTeamDoc(next);
        setSelectedId(roleId);
        setUndoTakenOut(null);
        if (next.takenOut.length === 0) setShowBin(false);
        onStatus?.(`${label ?? "Role"} put back in ${projectName}.`);
      }
    } catch (error) {
      reportError(error, "Could not put this role back.");
    } finally {
      setSaving(false);
    }
  };

  const handleAddBuiltinRole = async (roleId: string) => {
    if (!teamDoc) return;
    if (teamDoc.takenOut.some((item) => item.id === roleId)) {
      await handlePutBack(roleId);
      setAddingRole(false);
      return;
    }
    if (!teamDoc.uses.includes(roleId)) {
      const next = await applyTeamSave({ projectId, uses: [...teamDoc.uses, roleId] });
      if (next) setSelectedId(roleId);
    }
    setAddingRole(false);
  };

  const handleCreateLocalRole = async (event: FormEvent) => {
    event.preventDefault();
    const label = newRoleName.trim();
    if (!label || !teamDoc) return;
    const slugBase = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "custom-role";

    let id = slugBase;
    let counter = 2;
    const existing = new Set([...teamDoc.uses, ...Object.keys(teamDoc.localRoles), ...teamDoc.takenOut.map((t) => t.id)]);
    while (existing.has(id)) {
      id = `${slugBase}-${counter}`;
      counter += 1;
    }
    const color = JOB_ROLE_COLORS[resolvedRoles.length % (JOB_ROLE_COLORS.length - 1)]?.id ?? "neutral";
    const next = await applyTeamSave({
      projectId,
      uses: [...teamDoc.uses, id],
      localRoles: {
        ...teamDoc.localRoles,
        [id]: {
          id,
          source: "user",
          label,
          summary: "",
          icon: "tag",
          color,
          knownAs: { label, icon: "tag", color },
        },
      },
    });
    if (next) {
      setSelectedId(id);
      setNewRoleName("");
      setAddingRole(false);
    }
  };

  const handleDefaultHolderChange = async (field: DefaultHolderField, nextAgentId: string) => {
    const clean = nextAgentId.trim() || null;
    try {
      const updated = await saveProjectRolePolicy(projectId, { [field]: clean }, { patch: true });
      if (activeProjectRef.current === projectId) {
        setPolicy(updated);
      }
    } catch (error) {
      reportError(error, "Could not update default holder.");
    }
  };

  const handleJobToggle = async (role: ResolvedTeamRole, jobName: string, enabled: boolean) => {
    await updateRoleDelta(role, (prev) => {
      const current = new Set(prev.jobsDisabled ?? []);
      if (enabled) current.delete(jobName);
      else current.add(jobName);
      return { ...prev, jobsDisabled: Array.from(current) };
    });
  };

  const handleJobRunMode = async (role: ResolvedTeamRole, jobName: string, run: RoleJobRun) => {
    await updateRoleDelta(role, (prev) => ({
      ...prev,
      jobsRun: { ...(prev.jobsRun ?? {}), [jobName]: run },
    }));
  };

  const handleJobAdd = async (role: ResolvedTeamRole, jobName: string) => {
    await updateRoleDelta(role, (prev) => ({
      ...prev,
      jobsAdd: [...(prev.jobsAdd ?? []).filter((j) => j.name !== jobName), { name: jobName, run: "each" }],
      jobsRemove: (prev.jobsRemove ?? []).filter((name) => name !== jobName),
      jobsDisabled: (prev.jobsDisabled ?? []).filter((name) => name !== jobName),
    }));
  };

  const handleJobCreate = async (
    role: ResolvedTeamRole,
    job: { name: string; kind: RoleJobKind; when: string },
  ) => {
    if (!teamDoc) return;
    const nextJobs = teamDoc.jobs.some((existing) => existing.name === job.name)
      ? teamDoc.jobs
      : [...teamDoc.jobs, { ...job, summary: "" }];
    const prev: TeamRoleDelta = teamDoc.roleDeltas[role.id] ?? { source: role.source };
    const nextDelta: TeamRoleDelta = {
      ...prev,
      jobsAdd: [...(prev.jobsAdd ?? []).filter((j) => j.name !== job.name), { name: job.name, run: "each" }],
      jobsRemove: (prev.jobsRemove ?? []).filter((name) => name !== job.name),
      jobsDisabled: (prev.jobsDisabled ?? []).filter((name) => name !== job.name),
    };
    await applyTeamSave({
      projectId,
      jobs: nextJobs,
      roles: { ...teamDoc.roleDeltas, [role.id]: nextDelta },
    });
  };

  const handleJobRemove = async (role: ResolvedTeamRole, jobName: string) => {
    await updateRoleDelta(role, (prev) => ({
      ...prev,
      jobsAdd: (prev.jobsAdd ?? []).filter((j) => j.name !== jobName),
      jobsRemove: [...new Set([...(prev.jobsRemove ?? []), jobName])],
      jobsDisabled: (prev.jobsDisabled ?? []).filter((name) => name !== jobName),
    }));
  };

  const handleSwitchCommitLocal = useCallback(
    async (agentId: string, commit: RoleSwitchLocalCommit) => {
      if (activeProjectRef.current !== projectId) return;
      setGatewayMemberRoles((prev) => {
        const next = { ...prev };
        if (commit.memberRole.action === "clear") {
          delete next[agentId];
        } else {
          next[agentId] = commit.memberRole.roleId;
        }
        return next;
      });
      const result = await saveTeamMemberOverlay((doc) => {
        const nextMembers = { ...doc.memberRoles };
        if (commit.memberRole.action === "clear") {
          delete nextMembers[agentId];
        } else {
          nextMembers[agentId] = commit.memberRole.roleId;
        }
        const nextChanges = commit.change
          ? [{ ...commit.change, id: `${commit.change.at}-${commit.change.agentId}` }, ...doc.changes].slice(0, 40)
          : undefined;
        return { memberRoles: nextMembers, ...(nextChanges ? { changes: nextChanges } : {}) };
      });
      if (result.ok) {
        switchSyncWarningRef.current = null;
      } else {
        const reason = humanErrorMessage(result.error, "Could not update this project's team record.");
        switchSyncWarningRef.current = `The role changed on Gateway, but this project's team record could not be saved: ${reason}`;
        onStatus?.(switchSyncWarningRef.current, true);
        void refreshGatewayMemberRoles();
        void loadTeamDoc();
      }
    },
    [loadTeamDoc, onStatus, projectId, refreshGatewayMemberRoles, saveTeamMemberOverlay],
  );

  const unusedBuiltins = useMemo(
    () => BUILTIN_CATALOGUE.filter((item) => !resolvedRoles.some((r) => r.id === item.id)),
    [resolvedRoles],
  );
  const takenOutList = teamDoc?.takenOut ?? [];
  const activeRoleTone = selectedRole ? jobRoleColorVar(safeColor(selectedRole.color)) : "var(--lens-text-secondary)";

  const defaultHolderSpec = selectedRole ? DEFAULT_HOLDER_META[selectedRole.id] : undefined;
  const currentDefaultHolderId = defaultHolderSpec ? (policy?.[defaultHolderSpec.field] ?? "") : "";
  const currentDefaultHolderName = currentDefaultHolderId
    ? agents.find((a) => a.agentId === currentDefaultHolderId)?.name ?? "Assigned agent"
    : "Whoever is free";

  const selectedJobs = useMemo(() => {
    if (!selectedRole) return [];
    const disabled = new Set(selectedRole.disabledJobs);
    const merged = new Map<string, { name: string; run: RoleJobRun; enabled: boolean }>();
    for (const job of selectedRole.bundle.jobs) {
      merged.set(job.name, { name: job.name, run: job.run, enabled: !disabled.has(job.name) });
    }
    for (const name of selectedRole.disabledJobs) {
      if (!merged.has(name)) {
        merged.set(name, { name, run: "each", enabled: false });
      }
    }
    return Array.from(merged.values());
  }, [selectedRole]);

  const roleToolTargets = useMemo(() => {
    if (!selectedRole) return [];
    return Object.keys(selectedRole.bundle.hubGrants ?? {}).sort();
  }, [selectedRole]);

  return (
    <div className="ps-tm" data-testid="project-settings-team">
      <div className="ps-rl" role="tablist" aria-label="Roles">
        <button
          type="button"
          role="tab"
          aria-selected={selectedId === "all"}
          style={{ "--ps-role-tone": "var(--lens-text-secondary)" } as CSSProperties}
          onClick={() => {
            setSelectedId("all");
            setRenaming(false);
          }}
        >
          <span className="ps-rm">
            <Globe size={16} aria-hidden="true" />
          </span>
          <span className="ps-rn">
            <b>Everybody</b>
            <small>The base for all</small>
          </span>
        </button>

        {resolvedRoles.map((role) => {
          const held = holdersOf(role.id);
          const sub = held.length ? held.map((a) => a.name).join(", ") : "Nobody yet";
          return (
            <button
              key={role.id}
              type="button"
              role="tab"
              aria-selected={selectedId === role.id}
              style={{ "--ps-role-tone": jobRoleColorVar(safeColor(role.color)) } as CSSProperties}
              onClick={() => {
                setSelectedId(role.id);
                setRenaming(false);
              }}
            >
              <span className="ps-rm">
                <JobRoleIcon icon={safeIcon(role.icon)} size={16} />
              </span>
              <span className="ps-rn">
                <b>
                  {role.label}
                  {role.pluginUnavailable ? (
                    <AlertTriangle
                      size={12}
                      className="ps-role-warn-ico"
                      aria-label="Plugin unavailable"
                    />
                  ) : role.differences.length > 0 ? (
                    <span className="ps-diff-dot" title="Changed in this project" aria-label="Changed in this project" />
                  ) : null}
                </b>
                <small>{sub}</small>
              </span>
            </button>
          );
        })}

        <Popover open={addingRole} onOpenChange={setAddingRole}>
          <PopoverTrigger asChild>
            <button type="button" className="ps-nr">
              <span className="ps-rm">
                <Plus size={16} aria-hidden="true" />
              </span>
              <span className="ps-rn">
                <b>Add a role</b>
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="ps-team-pop" aria-label="Add a role">
            <div className="ps-team-pop-title">Add a role to {projectName}</div>
            {unusedBuiltins.length > 0 ? (
              <div className="ps-team-pop-list" role="menu" onKeyDown={onTeamMenuKeyDown}>
                {unusedBuiltins.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitem"
                    className="ps-team-pop-row"
                    onClick={() => void handleAddBuiltinRole(preset.id)}
                  >
                    <span>{preset.label}</span>
                    <small>{preset.summary}</small>
                  </button>
                ))}
              </div>
            ) : null}
            <form className="ps-team-pop-form" onSubmit={(event) => void handleCreateLocalRole(event)}>
              <TextField
                aria-label="New role name"
                placeholder="Or name a new role"
                value={newRoleName}
                onChange={(event) => setNewRoleName(event.target.value)}
              />
              <RowButton kind="key" type="submit" disabled={!newRoleName.trim() || saving}>
                Add
              </RowButton>
            </form>
          </PopoverContent>
        </Popover>

        {takenOutList.length > 0 ? (
          <div className="ps-bin">
            <RowButton kind="quiet" aria-expanded={showBin} onClick={() => setShowBin((v) => !v)}>
              <Trash2 size={14} aria-hidden="true" />
              Taken out <small>{takenOutList.length}</small>
            </RowButton>
            {showBin
              ? takenOutList.map((item) => {
                  const label = item.knownAs?.label || "Taken out role";
                  const icon = safeIcon(item.knownAs?.icon ?? "tag");
                  const color = safeColor(item.knownAs?.color ?? "neutral");
                  return (
                    <div
                      key={item.id}
                      className="ps-bi"
                      style={{ "--ps-role-tone": jobRoleColorVar(color) } as CSSProperties}
                    >
                      <span className="ps-rm">
                        <JobRoleIcon icon={icon} size={15} />
                      </span>
                      <span className="ps-rn">
                        <b>{label}</b>
                        <small>{item.at ? relativeTime(item.at) : "Taken out"}</small>
                      </span>
                      <RowButton disabled={saving} onClick={() => void handlePutBack(item.id, label)}>
                        Put back
                      </RowButton>
                    </div>
                  );
                })
              : null}
          </div>
        ) : null}
      </div>

      <div className="ps-rd" style={{ "--ps-role-tone": activeRoleTone } as CSSProperties}>
        {docError ? (
          <p className="ps-team-error" role="alert">
            {docError}
          </p>
        ) : null}

        {!selectedRole ? (
          <>
            <div className="ps-rh">
              <span className="ps-rm is-big">
                <Globe size={22} aria-hidden="true" />
              </span>
              <div className="ps-rh-copy">
                <h3>Everybody</h3>
                <p>What every agent of this project gets, whatever its role.</p>
              </div>
            </div>

            <GuideSection
              projectId={projectId}
              skillName={BASE_SKILL}
              defaultBody={BASE_SKILL_STARTING_TEXT}
              heading="Guide for everybody"
              subtitle="Loaded by every agent in this project"
              placeholder="Write how work moves in this project"
              afterNote="Agents at work get it at their next start."
            />

            <div className="ps-ln ps-two">
              <div>
                <h4>Skills it starts with</h4>
                <div className="ps-cps">
                  <SkillChip
                    name={BASE_SKILL}
                    description="The base skill for how agents work in a Lens project."
                    locked
                  />
                  {(teamDoc?.effectiveBaseSkills ?? []).map((name) => (
                    <SkillChip
                      key={name}
                      name={name}
                      description={describeSkill(name)}
                      changed={teamDoc?.base.skillsAdd.includes(name)}
                      onRemove={() => void handleBaseSkillRemove(name)}
                    />
                  ))}
                  <SkillAddMenu
                    library={library}
                    have={[BASE_SKILL, ...(teamDoc?.effectiveBaseSkills ?? [])]}
                    onAdd={(name) => void handleBaseSkillAdd(name)}
                  />
                </div>
              </div>
              <div>
                <h4>Tools</h4>
                <p className="lens-rows-after ps-team-after">
                  Tools are given to each agent. Press an agent to change them.
                </p>
                {agents.length > 0 ? (
                  <div className="ps-tool-agents">
                    {agents.map((agent) => (
                      <button
                        key={agent.agentId}
                        type="button"
                        className="ps-tool-agent-btn"
                        onClick={() => onOpenMember(agent.agentId, "access")}
                      >
                        <Identicon seed={agent.name} className="ps-face-sm" />
                        <span>{agent.name}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>

            {board ? (
              <div className="ps-ln">
                <h4>Tickets</h4>
                <ClosePolicy projectId={projectId} />
              </div>
            ) : null}

            <div className="ps-ln">
              <h4>Rules for all projects</h4>
              <SettingLine label="Team rules" hint="One document for every agent on this computer">
                <RowButton kind="quiet" onClick={() => setTeamRulesExpanded((v) => !v)}>
                  {teamRulesExpanded ? "Hide" : "Edit here"}
                </RowButton>
                {teamRulesPath ? (
                  <RowButton onClick={() => openFileInApp(teamRulesPath)}>
                    <Pencil size={14} aria-hidden="true" />
                    Open in editor
                  </RowButton>
                ) : null}
              </SettingLine>
              {teamRulesExpanded ? (
                <div className="ps-team-rules-box">
                  <TeamRulesPanel />
                </div>
              ) : null}
            </div>

            {unassignedAgents.length > 0 ? (
              <div className="ps-ln">
                <h4>Agents with no role</h4>
                <div className="ps-fc">
                  {unassignedAgents.map((agent) => (
                    <span key={agent.agentId} className="ps-pf">
                      <button
                        type="button"
                        className="ps-ag"
                        onClick={() => onOpenMember(agent.agentId)}
                      >
                        <Identicon seed={agent.name} className="ps-face" />
                        <b>{agent.name}</b>
                      </button>
                      <RoleMenu
                        agent={agent}
                        current={null}
                        roles={roleDefs}
                        state={effectiveRolesState}
                        onPick={(to, returnTo) => setSwitchAsk({ agent, from: null, to, returnTo })}
                      />
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="ps-ln">
              <SettingLine
                label="Team members"
                hint="Open one agent's guide, skills, MCP access and work"
                onOpen={onOpenTeamRoster}
              />
              {(teamDoc?.changes ?? []).length > 0 ? (
                <details className="ps-team-changes">
                  <summary>Recent role changes ({(teamDoc?.changes ?? []).length})</summary>
                  <ul>
                    {(teamDoc?.changes ?? []).slice(0, 8).map((change) => (
                      <li key={change.id}>
                        <b>
                          {change.agentName}: {change.fromLabel} → {change.toLabel}
                        </b>
                        <small>
                          {relativeTime(change.at)} · by {change.by} ·{" "}
                          {change.noteStatus === "unknown" ? "note not confirmed" : "note sent"}
                        </small>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          </>
        ) : (
          <>
            {selectedRole.pluginUnavailable ? (
              <div className="ps-plugin-warn" role="status">
                <AlertTriangle size={16} aria-hidden="true" />
                <span>
                  The plugin that introduced this role is unavailable. Nothing was removed. Its agents keep the role;
                  give them another one or take the role out.
                </span>
              </div>
            ) : null}

            <div className="ps-rh">
              <Popover>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="ps-rm is-big ps-rm-btn"
                    aria-label={`Change ${selectedRole.label}'s icon and colour`}
                    title="Change icon and colour"
                  >
                    <JobRoleIcon icon={safeIcon(selectedRole.icon)} size={22} />
                  </button>
                </PopoverTrigger>
                <PopoverContent align="start" className="ps-team-pop" aria-label="Icon and colour">
                  <div className="ps-team-pop-title">Colour</div>
                  <div className="ps-look-grid">
                    {JOB_ROLE_COLORS.map((color) => (
                      <button
                        key={color.id}
                        type="button"
                        className="ps-look-hue"
                        aria-label={`${color.label} colour`}
                        aria-pressed={selectedRole.color === color.id}
                        style={{ backgroundColor: color.token }}
                        onClick={() => void handleRoleLookChange(selectedRole, { color: color.id })}
                      />
                    ))}
                  </div>
                  <div className="ps-team-pop-title">Icon</div>
                  <div className="ps-look-grid">
                    {JOB_ROLE_ICONS.map((icon) => (
                      <button
                        key={icon.id}
                        type="button"
                        className="ps-look-ico"
                        aria-label={`${icon.label} icon`}
                        aria-pressed={selectedRole.icon === icon.id}
                        onClick={() => void handleRoleLookChange(selectedRole, { icon: icon.id })}
                      >
                        <JobRoleIcon icon={icon.id} size={14} />
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>

              <div className="ps-rh-copy">
                {renaming ? (
                  <TextField
                    aria-label="Role name"
                    value={renameDraft}
                    autoFocus
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onBlur={() => {
                      const clean = renameDraft.trim();
                      setRenaming(false);
                      if (clean && clean !== selectedRole.label) {
                        void handleRoleLookChange(selectedRole, { label: clean });
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                      if (event.key === "Escape") setRenaming(false);
                    }}
                  />
                ) : (
                  <h3>
                    {selectedRole.label}
                    <button
                      type="button"
                      className="ps-rename-btn"
                      aria-label={`Rename ${selectedRole.label}`}
                      title="Rename"
                      onClick={() => {
                        setRenameDraft(selectedRole.label);
                        setRenaming(true);
                      }}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                  </h3>
                )}
                {selectedRole.summary ? <p>{selectedRole.summary}</p> : null}
              </div>

              {selectedRole.differences.length > 0 ? (
                <div className="ps-sp ps-diff-actions">
                  <span className="ps-diff-pill" title={`Changed here: ${formatDifferenceList(selectedRole.differences)}`}>
                    Changed here: {formatDifferenceList(selectedRole.differences)}
                  </span>
                  {teamDoc && !selectedRole.pluginUnavailable ? (
                    <RowButton disabled={saving} onClick={() => void handleResetToLibrary(selectedRole)}>
                      <RotateCcw size={13} aria-hidden="true" />
                      As in the library
                    </RowButton>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="ps-ln">
              <h4>Who has it</h4>
              <div className="ps-fc">
                {holdersOf(selectedRole.id).map((agent) => (
                  <span key={agent.agentId} className="ps-pf">
                    <Popover>
                      <PopoverTrigger asChild>
                        <button type="button" className="ps-ag" title={`What holds only for ${agent.name}`}>
                          <Identicon seed={agent.name} className="ps-face" />
                          <b>{agent.name}</b>
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="ps-team-pop" aria-label={agent.name}>
                        <div className="ps-team-pop-list" role="menu" onKeyDown={onTeamMenuKeyDown}>
                          <button
                            type="button"
                            role="menuitem"
                            className="ps-team-pop-row"
                            onClick={() => onOpenMember(agent.agentId)}
                          >
                            <span>Only for {agent.name}: guide, skills, tools</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="ps-team-pop-row"
                            onClick={() =>
                              setSwitchAsk({
                                agent,
                                from: toJobRoleDefinition(selectedRole),
                                to: null,
                                returnTo: null,
                              })
                            }
                          >
                            <span>Take {selectedRole.label} from {agent.name}</span>
                          </button>
                        </div>
                      </PopoverContent>
                    </Popover>
                    <button
                      type="button"
                      className="ps-pf-cut"
                      aria-label={`Take the role from ${agent.name}`}
                      onClick={() =>
                        setSwitchAsk({
                          agent,
                          from: toJobRoleDefinition(selectedRole),
                          to: null,
                          returnTo: null,
                        })
                      }
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                ))}

                <Popover>
                  <PopoverTrigger asChild>
                    <RowButton kind="quiet">
                      <Plus size={14} aria-hidden="true" />
                      Add
                    </RowButton>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="ps-team-pop" aria-label={`Add agent to ${selectedRole.label}`}>
                    <div className="ps-team-pop-title">Give {selectedRole.label} to</div>
                    {agents.filter((a) => roleOf(a)?.id !== selectedRole.id).length === 0 ? (
                      <p className="ps-team-pop-note">No other linked agent to add.</p>
                    ) : (
                      <div className="ps-team-pop-list" role="menu" onKeyDown={onTeamMenuKeyDown}>
                        {agents
                          .filter((a) => roleOf(a)?.id !== selectedRole.id)
                          .map((agent) => (
                            <button
                              key={agent.agentId}
                              type="button"
                              role="menuitem"
                              className="ps-team-pop-row"
                              onClick={() =>
                                setSwitchAsk({
                                  agent,
                                  from: roleOf(agent),
                                  to: toJobRoleDefinition(selectedRole),
                                  returnTo: null,
                                })
                              }
                            >
                              <Identicon seed={agent.name} className="ps-face-sm" />
                              <span>{agent.name}</span>
                              {roleOf(agent) ? <small>{roleOf(agent)!.label}</small> : null}
                            </button>
                          ))}
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
              </div>

              {defaultHolderSpec ? (
                <SettingLine label={defaultHolderSpec.label}>
                  <OneOf
                    label={defaultHolderSpec.label}
                    value={currentDefaultHolderId}
                    shown={currentDefaultHolderName}
                    options={[
                      { value: "", label: "Whoever is free" },
                      ...agents.map((a) => ({ value: a.agentId, label: a.name })),
                    ]}
                    onChange={(value) => void handleDefaultHolderChange(defaultHolderSpec.field, value)}
                  />
                </SettingLine>
              ) : null}
            </div>

            <GuideSection
              projectId={projectId}
              skillName={roleSkillFile(selectedRole.id.replace(/:/g, "-"))}
              defaultBody={roleSkillStartingText(selectedRole.id.replace(/:/g, "-"), selectedRole.label)}
              heading={`Only in ${projectName}`}
              subtitle={selectedRole.hasProjectGuide ? "Changed in this project" : "Comes on top of the guide of the role"}
              placeholder={`What ${selectedRole.label.toLowerCase()} should know about ${projectName}`}
              compact
              onSaved={() => void loadTeamDoc()}
            />

            <div className="ps-ln ps-two">
              <div>
                <h4>Skills</h4>
                <div className="ps-cps">
                  {!selectedRole.id.includes(":") ? (
                    <SkillChip
                      name={roleSkillFile(selectedRole.id)}
                      description="This role's project guide file."
                      locked
                    />
                  ) : null}
                  {selectedRole.bundle.skills.map((name) => (
                    <SkillChip
                      key={name}
                      name={name}
                      description={describeSkill(name)}
                      changed={teamDoc?.roleDeltas[selectedRole.id]?.skillsAdd?.includes(name)}
                      onRemove={() => void handleRoleSkillRemove(selectedRole, name)}
                    />
                  ))}
                  <SkillAddMenu
                    library={library}
                    have={[roleSkillFile(selectedRole.id), ...selectedRole.bundle.skills]}
                    onAdd={(name) => void handleRoleSkillAdd(selectedRole, name)}
                  />
                </div>
              </div>
              <div>
                <h4>Tools</h4>
                <div className="ps-cps">
                  {roleToolTargets.length > 0 ? (
                    roleToolTargets.map((target) => (
                      <span key={target} className="ps-chip">
                        <span className="ps-chip-link">
                          <Wrench size={13} aria-hidden="true" />
                          <span>{target}</span>
                        </span>
                      </span>
                    ))
                  ) : (
                    <p className="lens-rows-after ps-team-after">
                      Tools are given to each agent. Press an agent above to change them.
                    </p>
                  )}
                </div>
              </div>
            </div>

            <div className="ps-ln">
              <h4>Jobs it brings</h4>
              {selectedJobs.length === 0 ? (
                <p className="lens-rows-after ps-team-after">None.</p>
              ) : (
                selectedJobs.map((item) => {
                  const info = jobInfo(catalogue, item.name);
                  return (
                    <SettingLine
                      key={item.name}
                      label={item.name}
                      hint={info.when || info.summary || (info.kind === "notice" ? "Notice" : "Routine")}
                    >
                      <span className="ps-team-seg" role="group" aria-label={`Who runs ${item.name}`}>
                        <button
                          type="button"
                          aria-pressed={item.run === "each"}
                          onClick={() => void handleJobRunMode(selectedRole, item.name, "each")}
                        >
                          Each agent
                        </button>
                        <button
                          type="button"
                          aria-pressed={item.run === "one"}
                          onClick={() => void handleJobRunMode(selectedRole, item.name, "one")}
                        >
                          One agent
                        </button>
                      </span>
                      <RowButton
                        role="switch"
                        aria-checked={item.enabled}
                        onClick={() => void handleJobToggle(selectedRole, item.name, !item.enabled)}
                      >
                        {item.enabled ? "On" : "Off"}
                      </RowButton>
                      <RowButton
                        kind="icon"
                        aria-label={`Stop bringing ${item.name}`}
                        title="Stop bringing this job"
                        onClick={() => void handleJobRemove(selectedRole, item.name)}
                      >
                        <X aria-hidden="true" />
                      </RowButton>
                    </SettingLine>
                  );
                })
              )}
              <div className="ps-team-job-add">
                <JobAddMenu
                  roleLabel={selectedRole.label}
                  catalogue={catalogue}
                  linked={selectedJobs.map((j) => j.name)}
                  onLink={(name) => void handleJobAdd(selectedRole, name)}
                  onCreate={(job) => void handleJobCreate(selectedRole, job)}
                />
              </div>
            </div>

            <div className="ps-ln">
              <BootLine label={`A ${selectedRole.label} is sent`} line={bootLine(effectiveRolesState, selectedRole.id)} />
            </div>

            <div className="ps-ln ps-end">
              <RowButton kind="quiet" disabled={saving} onClick={() => void handleTakeOut(selectedRole)}>
                <Minus size={14} aria-hidden="true" />
                Take out of {projectName}
              </RowButton>
              <small>
                {(() => {
                  const count = holdersOf(selectedRole.id).length;
                  if (count === 0) return "Nobody has it. It stays in the library.";
                  if (count === 1) return `${holdersOf(selectedRole.id)[0]!.name} has no role then. It stays in the library.`;
                  return `${count} agents have no role then. It stays in the library.`;
                })()}
              </small>
            </div>
          </>
        )}
      </div>

      {undoTakenOut ? (
        <div className="ps-undo-bar" role="status">
          <span>
            {undoTakenOut.label} taken out of {projectName}
          </span>
          <RowButton onClick={() => void handlePutBack(undoTakenOut.roleId, undoTakenOut.label)}>
            Undo
          </RowButton>
        </div>
      ) : null}

      {switchAsk ? (
        <SwitchDialog
          ask={switchAsk}
          projectId={projectId}
          state={effectiveRolesState}
          ownJobs={ownJobsOf(switchAsk.agent)}
          catalogue={catalogue}
          driver={driver}
          by="you"
          onCommitLocal={(commit) => handleSwitchCommitLocal(switchAsk.agent.agentId, commit)}
          onClose={(done) => {
            setSwitchAsk(null);
            const syncWarning = switchSyncWarningRef.current;
            switchSyncWarningRef.current = null;
            if (syncWarning) {
              onStatus?.(done ? `${done} ${syncWarning}` : syncWarning, true);
              void refreshGatewayMemberRoles();
              void loadTeamDoc();
            } else if (done) {
              onStatus?.(done);
              void refreshGatewayMemberRoles();
              void loadTeamDoc();
            }
          }}
        />
      ) : null}
    </div>
  );
}
