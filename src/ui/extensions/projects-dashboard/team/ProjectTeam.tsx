import { Rings } from "@/ui/design/motion/Rings";
import { Swaps } from "@/ui/design/motion/Swaps";
import { CopySign, CopyWord } from "@/ui/design/motion/CopyWords";
import { formatSupportDetails } from "@/lib/humanLabels";
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Check, ChevronDown, ChevronRight, Eye, Folder, History, Layers, ListChecks, Lock, Minus, MoreHorizontal,
  PanelRight, Pencil, Plug, Plus, RotateCcw, Search, Shield, Shuffle, Sparkle, Terminal, User, Users,
} from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { Identicon, identiconMark } from "@/ui/design/primitives/display";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { JobRoleIcon, jobRoleColorVar } from "@/ui/design/patterns/badges/jobRoleVisuals";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";
import { PresentationMarkView } from "@/ui/workbench/chrome/header/PresentationMark";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  hydrateProjectRoles,
  MentionField,
  readProjectSkillFile,
  resolveEffectiveProjectMemberRole,
  resolveProjectJobRole,
  roleSkillFile,
  syncProjectMemberRoles,
  useDocumentNoteMentions,
  useProjectJobRoles,
  useProjectRoles,
  useRoleAgentDriver,
  type JobRoleDefinition,
  type ProjectRolesState,
  type RoleAgentConfigReadResult,
  type RoleAgentConfigSetScopeInput,
  type RoleMcpGrantEffectiveResult,
} from "@/ui/extensions/host";
import type { LucideIcon } from "lucide-react";
import { useProjectLinkedFleetAndLinks } from "../useProjectLinkedFleet";
import { rolesAgentsFromFleet } from "../roles/ProjectRolesTab";
import { SwitchDialog, type RolesAgent, type SwitchAsk } from "../roles/RolesAgents";
import { relativeTime, roleSkillStartingText } from "../roles/rolesFormat";
import "../roles/roles.css";
import {
  EMPTY_LIBRARY,
  WORK_LABEL,
  changedHere,
  flipWrite,
  harnessKey,
  instructionsHistory,
  instructionsMeta,
  instructionsWrite,
  isInstructionsConflict,
  loadTeamAccess,
  loadTeamLibrary,
  memberIdentity,
  memberInstructions,
  sinceDate,
  skillsShown,
  splitSkillFile,
  teamSkills,
  teamTools,
  toolWarnings,
  workState,
  type TeamAccessSummary,
  type TeamConfigLibrary,
  type TeamDriver,
  type TeamItem,
  type TeamTicket,
  type ToolWarning,
  type WorkState,
} from "./teamModel";
import "./team.css";

type Read = { state: "loading" } | { state: "ready"; read: RoleAgentConfigReadResult } | { state: "error"; message: string };
type Tab = "role" | "access" | "work";

export type TeamViewProps = {
  projectId: string;
  projectName: string;
  projectIcon: LucideIcon;
  /** The project's cover (ProjectLandscape index) drawn behind the headers. */
  coverIndex: number;
  agents: readonly RolesAgent[];
  roles: readonly JobRoleDefinition[];
  rolesState: ProjectRolesState;
  driver: TeamDriver | null;
  tickets: readonly TeamTicket[] | null;
  onSettings: () => void;
  onOpenTicket?: (id: string) => void;
  /** The member opened first; the team list when omitted. */
  initialAgentId?: string | null;
  initialTab?: Tab;
  by?: string;
};

/** Settings / Team for one project: the team list and each member's page. */
export function ProjectTeam({ projectId, ...rest }: Omit<TeamViewProps, "agents" | "roles" | "rolesState" | "driver" | "projectId"> & { projectId: string }) {
  const fleet = useProjectLinkedFleetAndLinks(projectId);
  const roles = useProjectJobRoles(projectId);
  const rolesState = useProjectRoles(projectId);
  const agents = useMemo(
    () => rolesAgentsFromFleet(fleet.members, fleet.links, rolesState),
    [fleet.members, fleet.links, rolesState],
  );
  const driver = useRoleAgentDriver();
  useEffect(() => {
    void hydrateProjectRoles(projectId);
  }, [projectId]);
  return <TeamView projectId={projectId} agents={agents} roles={roles} rolesState={rolesState} driver={driver} {...rest} />;
}

function roleFor(projectId: string, roles: readonly JobRoleDefinition[], raw: string | null): JobRoleDefinition | null {
  const resolved = resolveProjectJobRole(projectId, raw, { roles });
  return resolved && !resolved.custom ? roles.find((role) => role.id === resolved.id) ?? null : null;
}

function errorText(error: unknown) {
  return humanErrorMessage(error, "Something went wrong. Please try again.");
}

/** Each role's one-line purpose: the description of its skill file here, or
 *  of the starting text when the project has not written one. */
function useRolePurposes(projectId: string, roles: readonly JobRoleDefinition[]): Record<string, string> {
  const [purposes, setPurposes] = useState<Record<string, string>>({});
  const key = roles.map((r) => `${r.id}:${r.label}`).join("|");
  useEffect(() => {
    let live = true;
    for (const role of roles) {
      new Promise<Awaited<ReturnType<typeof readProjectSkillFile>>>((resolve) => resolve(readProjectSkillFile(projectId, roleSkillFile(role.id)))).then(
        (file) => {
          const body = file.exists ? file.body : roleSkillStartingText(role.id, role.label);
          const purpose = splitSkillFile(body).description;
          if (live) setPurposes((cur) => ({ ...cur, [role.id]: purpose }));
        },
        () => undefined,
      );
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, key]);
  return purposes;
}

export function TeamView(props: TeamViewProps) {
  const { projectId, roles, rolesState, driver } = props;
  const agents = useMemo(
    () =>
      props.agents.map((agent) => {
        const eff = resolveEffectiveProjectMemberRole(rolesState, agent.agentId, agent.jobRole);
        return eff.memberPresent
          ? { ...agent, jobRole: eff.effectiveRoleId, memberPresent: true }
          : { ...agent, jobRole: eff.effectiveRoleId, memberPresent: agent.memberPresent ?? false };
      }),
    [props.agents, rolesState],
  );
  const [open, setOpen] = useState<string | null>(props.initialAgentId ?? null);
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "role");
  const [switching, setSwitching] = useState(false);
  const [reads, setReads] = useState<Record<string, Read>>({});
  const [libraries, setLibraries] = useState<Record<string, TeamConfigLibrary>>({});
  const purposes = useRolePurposes(projectId, roles);

  const readMember = useCallback((agent: RolesAgent) => {
    if (!driver?.readAgentConfig) {
      setReads((cur) => ({ ...cur, [agent.agentId]: { state: "error", message: "The Nexus plugin is not running." } }));
      return () => undefined;
    }
    let live = true;
    const role = roleFor(projectId, roles, agent.jobRole);
    driver.readAgentConfig({ harness: harnessKey(agent.harness), project: projectId, role: role?.id ?? null, agentId: agent.agentId }).then(
      (read) => {
        if (!live) return;
        if (read.projectMembers !== undefined) {
          syncProjectMemberRoles(projectId, read.projectMembers[projectId] ?? {});
        }
        setReads((cur) => ({ ...cur, [agent.agentId]: { state: "ready", read } }));
      },
      (error) => { if (live) setReads((cur) => ({ ...cur, [agent.agentId]: { state: "error", message: errorText(error) } })); },
    );
    return () => { live = false; };
  }, [driver, projectId, roles]);

  const agentKey = agents
    .map((a) => `${a.agentId}:${a.jobRole ?? ""}:${a.memberPresent ? "1" : "0"}`)
    .join("|");
  const rolesKey = roles
    .map((r) => `${r.id}:${r.label}:${r.icon}:${r.color}`)
    .join("|");
  useEffect(() => {
    const stops = agents.map(readMember);
    return () => stops.forEach((stop) => stop());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, agentKey, rolesKey, readMember]);

  const harnesses = [...new Set(agents.map((a) => harnessKey(a.harness)))].join("|");
  useEffect(() => {
    let live = true;
    for (const harness of harnesses ? harnesses.split("|") : []) {
      loadTeamLibrary(driver, { harness, project: projectId }).then(
        (lib) => { if (live) setLibraries((cur) => ({ ...cur, [harness]: lib })); },
        () => { if (live) setLibraries((cur) => ({ ...cur, [harness]: EMPTY_LIBRARY })); },
      );
    }
    return () => { live = false; };
  }, [driver, harnesses, projectId]);

  const member = open ? agents.find((a) => a.agentId === open) ?? null : null;
  const library = (agent: RolesAgent) => libraries[harnessKey(agent.harness)] ?? EMPTY_LIBRARY;
  const openMember = (id: string | null, nextTab: Tab = "role") => { setOpen(id); setTab(nextTab); setSwitching(false); };
  const Icon = props.projectIcon;

  return (
    <div className="lens-team" data-testid="project-team">
      <nav className="tm-crumbs" aria-label="Breadcrumb">
        <span className="tm-pg" aria-hidden="true"><Icon size={16} /></span>
        <b>{props.projectName}</b><em>/</em>
        <button type="button" onClick={props.onSettings}>Settings</button><em>/</em>
        {member ? <>
          <button type="button" onClick={() => openMember(null)}>Team</button><em>/</em>
          <button type="button" className="tm-crumb-member" aria-label="Switch member" onClick={() => setSwitching(true)}>
            <b>{member.name}</b><ChevronDown size={13} aria-hidden="true" />
          </button>
        </> : <b>Team</b>}
      </nav>
      {member ? (
        <MemberPage
          key={member.agentId}
          {...props}
          agents={agents}
          tab={tab}
          setTab={setTab}
          member={member}
          role={roleFor(projectId, roles, member.jobRole)}
          purposes={purposes}
          read={reads[member.agentId] ?? { state: "loading" }}
          library={library(member)}
          reread={() => readMember(member)}
          onSwitch={() => setSwitching(true)}
        />
      ) : (
        <TeamList {...props} agents={agents} reads={reads} library={library} onOpen={(id) => openMember(id)} />
      )}
      {switching && member ? (
        <TeamDialog title={`${props.projectName} team`} onClose={() => setSwitching(false)}>
          <div className="lens-dialog-rows">{agents.map((agent) => {
            const role = roleFor(projectId, roles, agent.jobRole);
            return (
              <button key={agent.agentId} type="button" className="lens-dialog-row tm-chooser" data-chosen={agent.agentId === member.agentId || undefined} onClick={() => openMember(agent.agentId)}>
                <MemberAvatar agent={agent} />
                <span className="tm-grow">{agent.name}<small>{role?.label ?? "No role"}</small></span>
                <StatusMark agent={agent} />
                {agent.agentId === member.agentId ? <Check size={16} aria-hidden="true" /> : null}
              </button>
            );
          })}</div>
        </TeamDialog>
      ) : null}
    </div>
  );
}

// --- small pieces -------------------------------------------------------------

/** The themed Lens dialog, portalled to the body, Escape closes it. */
function TeamDialog({ title, note, onClose, children, footer, closeDisabled }: {
  title: string; note?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; closeDisabled?: boolean;
}) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <DialogFrame
      title={title}
      note={note}
      onClose={onClose}
      closeDisabled={closeDisabled ?? false}
      closeOnOverlayMouseDown={!closeDisabled}
      overlayClassName="tm-dialog-backdrop"
      panelClassName="lens-team-dialog"
      footer={footer}
    >
      {children}
    </DialogFrame>,
    document.body,
  );
}

function Count({ children }: { children: ReactNode }) {
  return <span className="tm-count">{children}</span>;
}

function Tone({ role }: { role: JobRoleDefinition | null }) {
  return (
    <span className="tm-tone" style={{ "--tm-tone": role ? jobRoleColorVar(role.color) : "var(--lens-text-muted)" } as CSSProperties} aria-hidden="true">
      {role ? <JobRoleIcon icon={role.icon} size={16} /> : <User size={16} />}
    </span>
  );
}

function avatarSeed(agent: RolesAgent): string {
  return agent.avatar?.seed ?? agent.name;
}

/** The member's avatar: their image, else their identicon. */
function MemberAvatar({ agent }: { agent: RolesAgent }) {
  return agent.avatar?.kind === "image"
    ? <img className="tm-idc" src={agent.avatar.dataUrl} alt="" />
    : <Identicon seed={avatarSeed(agent)} className="tm-idc" />;
}

const STATUS: Record<string, [string, string]> = {
  working: ["Working", "work"], waiting: ["Waiting", "wait"], idle: ["Idle", "idle"],
};

function statusOf(agent: RolesAgent): [string, string] {
  return agent.online ? STATUS[agent.activity ?? "idle"] ?? STATUS.idle : ["Offline", "off"];
}

function StatusMark({ agent }: { agent: RolesAgent }) {
  const [label, tone] = statusOf(agent);
  return <span className="tm-status"><i className="tm-dot" data-s={tone}><Rings when={tone} of={agent.agentId} /></i><Swaps name={label} way="flies">{label}</Swaps></span>;
}

function Harness({ agent }: { agent: RolesAgent }) {
  if (!agent.harness) return null;
  return (
    <span className="tm-brand">
      {agent.harnessMark ? <PresentationMarkView mark={agent.harnessMark} fallbackText="" focusable={false} /> : null}
      {agent.harness}
    </span>
  );
}

function Cover({ index }: { index: number }) {
  return <span className="tm-cover" aria-hidden="true"><ProjectLandscape index={index} /></span>;
}

function Empty({ icon: Icon, title, children, action }: { icon: LucideIcon; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="tm-empty">
      <Icon size={25} aria-hidden="true" />
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </div>
  );
}

function Panel({ icon: Icon, title, count, label, children }: { icon: LucideIcon; title: string; count?: ReactNode; label?: string; children: ReactNode }) {
  return (
    <section className="tm-panel" aria-label={label ?? title}>
      <div className="tm-paneltitle"><Icon size={17} aria-hidden="true" /><h2>{title}</h2>{count !== undefined ? <Count>{count}</Count> : null}</div>
      {children}
    </section>
  );
}

function itemsFor(
  read: Read,
  rolesState: ProjectRolesState,
  role: JobRoleDefinition | null,
  library: TeamConfigLibrary,
  liveEffective?: RoleMcpGrantEffectiveResult | null,
) {
  const r = read.state === "ready" ? read.read : null;
  return { skills: teamSkills(rolesState, role?.id ?? null, r, library), tools: teamTools(r, library, liveEffective) };
}

// --- list -----------------------------------------------------------------------

function TeamList(props: TeamViewProps & {
  reads: Record<string, Read>;
  library: (agent: RolesAgent) => TeamConfigLibrary;
  onOpen: (agentId: string) => void;
}) {
  const { projectId, agents, roles, rolesState, reads, library, projectName, onOpen } = props;
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const people = agents.filter((agent) => {
    const role = roleFor(projectId, roles, agent.jobRole);
    if (roleFilter !== "all" && (role?.id ?? "none") !== roleFilter) return false;
    return [agent.name, agent.harness ?? "", role?.label ?? "No role"].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  const groups = (["work", "wait", "idle", "off"] as const)
    .map((tone) => agents.filter((a) => statusOf(a)[1] === tone))
    .filter((group) => group.length > 0);
  const empty = agents.length === 0;

  return (
    <>
      <header className="tm-teamhead">
        <Cover index={props.coverIndex} />
        <h1>Team</h1>
        <div className="tm-summary">
          {empty ? projectName : groups.map((group) => {
            const [label, tone] = statusOf(group[0]);
            return <span key={tone} className="tm-status"><i className="tm-dot" data-s={tone} />{group.length} {label.toLowerCase()}</span>;
          })}
        </div>
      </header>
      <div className="tm-dirhead">
        <div className="tm-together"><h2>Members</h2><Count>{agents.length}</Count></div>
        {empty ? null : (
          <div className="tm-bar">
            <label className="tm-search"><Search size={16} aria-hidden="true" />
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a member" aria-label="Find a member" />
            </label>
            <select className="tm-select" value={roleFilter} onChange={(event) => setRoleFilter(event.target.value)} aria-label="Filter by role">
              <option value="all">All roles</option>
              {roles.map((role) => <option key={role.id} value={role.id}>{role.label}</option>)}
              <option value="none">No role</option>
            </select>
          </div>
        )}
      </div>
      <section className="tm-panel tm-roster" aria-label="Members">
        {empty ? (
          <Empty icon={Users} title="No members yet">Members linked to {projectName} will appear here.</Empty>
        ) : !people.length ? (
          <Empty icon={Search} title="No members found"
            action={<button type="button" className="tm-button" onClick={() => { setQuery(""); setRoleFilter("all"); }}>Clear filters</button>}>
            Try a different name or role.
          </Empty>
        ) : (
          <>
            <div className="tm-coltitles" aria-hidden="true">
              <span>Member</span><span>Project role</span><span>Status</span><span className="tm-counts">Skills / Tools</span><span>Changes</span>
            </div>
            {people.map((agent) => {
              const role = roleFor(projectId, roles, agent.jobRole);
              const read = reads[agent.agentId] ?? { state: "loading" };
              const { skills, tools } = itemsFor(read, rolesState, role, library(agent));
              const changes = changedHere([...skills, ...tools], read.state === "ready" ? read.read : null);
              const added = changes.filter((c) => c.on).length;
              const removed = changes.length - added;
              return (
                <button key={agent.agentId} type="button" className="tm-member" data-testid={`team-row-${agent.agentId}`}
                  aria-label={`Open ${agent.name}`} onClick={() => onOpen(agent.agentId)}>
                  <span className="tm-rolelabel tm-membername">
                    <MemberAvatar agent={agent} />
                    <span><b>{agent.name}</b><Harness agent={agent} /></span>
                  </span>
                  <span className="tm-rolelabel tm-assigned"><Tone role={role} />{role?.label ?? "No role"}</span>
                  <StatusMark agent={agent} />
                  <span className="tm-usage">
                    <span title="Skills"><Sparkle size={14} aria-hidden="true" />{skills.filter((s) => s.on).length}</span>
                    <span title="MCP tools"><Plug size={14} aria-hidden="true" />{tools.filter((t) => t.on).length}</span>
                  </span>
                  <span className="tm-chgs">
                    {added ? <span data-delta="add">+{added}</span> : null}
                    {removed ? <span data-delta="rem">−{removed}</span> : null}
                    {!changes.length ? <span className="tm-muted">—</span> : null}
                  </span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              );
            })}
          </>
        )}
      </section>
    </>
  );
}

// --- member page ------------------------------------------------------------------

type MemberProps = TeamViewProps & {
  tab: Tab;
  setTab: (tab: Tab) => void;
  member: RolesAgent;
  role: JobRoleDefinition | null;
  purposes: Record<string, string>;
  read: Read;
  library: TeamConfigLibrary;
  reread: () => void;
  onSwitch: () => void;
};

type MemberDialog = "identity" | "roles" | "edit" | "history" | null;

function MemberPage(props: MemberProps) {
  const { member, role, projectId, projectName, driver, read, library, tab } = props;
  const [access, setAccess] = useState<TeamAccessSummary | null | "unavailable">(null);
  const [hubEffective, setHubEffective] = useState<RoleMcpGrantEffectiveResult | null>(null);
  const [hubTick, setHubTick] = useState(0);
  const [ask, setAsk] = useState<SwitchAsk | null>(null);
  const [dialog, setDialog] = useState<MemberDialog>(null);
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    let live = true;
    loadTeamAccess(driver, { harness: harnessKey(member.harness), project: projectId, agentId: member.agentId, ...(member.gatewayUrl ? { gatewayUrl: member.gatewayUrl } : {}) })
      .then((a) => { if (live) setAccess(a ?? "unavailable"); }, () => { if (live) setAccess("unavailable"); });
    return () => { live = false; };
  }, [driver, member.agentId, member.gatewayUrl, member.harness, projectId]);

  useEffect(() => {
    if (!driver?.subscribeMcpHubChanged) return;
    return driver.subscribeMcpHubChanged(() => setHubTick((n) => n + 1));
  }, [driver]);

  useEffect(() => {
    let live = true;
    if (!driver?.readMcpGrantsEffective || !member.agentId) {
      setHubEffective(null);
      return;
    }
    void driver
      .readMcpGrantsEffective(member.agentId, { expectedGatewayUrl: member.gatewayUrl ?? undefined })
      .then((res) => { if (live) setHubEffective(res); })
      .catch(() => { if (live) setHubEffective(null); });
    return () => { live = false; };
  }, [driver, member.agentId, member.gatewayUrl, hubTick]);

  const { skills, tools } = itemsFor(read, props.rolesState, role, library, hubEffective);
  const changes = changedHere([...skills, ...tools], read.state === "ready" ? read.read : null);
  const openTickets = memberTickets(props.tickets, member).filter((t) => workState(t.status) !== "done");

  /** One write to the member-in-project scope (skills, custom MCP, instructions); resolves true when it landed. */
  async function write(input: RoleAgentConfigSetScopeInput): Promise<boolean> {
    if (!driver?.setAgentConfigScope || busy) return false;
    setBusy(true);
    setWriteError(null);
    setConflict(false);
    try {
      await driver.setAgentConfigScope(input);
      props.reread();
      return true;
    } catch (error) {
      setWriteError(errorText(error));
      setConflict(isInstructionsConflict(error));
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** Live MCP Hub grant/revoke for a Hub provider (never writes agentConfig). */
  async function writeHubGrant(target: string, turnOn: boolean): Promise<boolean> {
    if (!driver || busy) return false;
    const fn = turnOn ? driver.grantMcpAccess : driver.revokeMcpAccess;
    if (!fn) return false;
    setBusy(true);
    setWriteError(null);
    setConflict(false);
    try {
      await fn({
        agent: member.agentId,
        target,
        expectedRevision: hubEffective?.revision,
        expectedGatewayUrl: member.gatewayUrl ?? undefined,
      });
      setHubTick((n) => n + 1);
      return true;
    } catch (error) {
      setWriteError(errorText(error));
      setHubTick((n) => n + 1);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const purpose = role ? props.purposes[role.id] ?? "" : `Choose a role to load its instructions, skills and tools in ${projectName}.`;
  const others = props.agents.filter((a) => a.agentId !== member.agentId).slice(0, 3);
  const identity = memberIdentity(read.state === "ready" ? read.read : null);

  return (
    <>
      <header className="tm-hero">
        <Cover index={props.coverIndex} />
        <div className="tm-avatar" style={{ "--tm-ava": member.avatar?.kind === "image" ? "transparent" : identiconMark(avatarSeed(member)).bg } as CSSProperties}>
          <MemberAvatar agent={member} />
        </div>
        <div className="tm-title">
          <h1>
            <button type="button" className="tm-rolebutton" aria-label={role ? "Change role" : "Pick a role"} title={role ? "Change role" : "Pick a role"}
              onClick={() => setDialog("roles")}>
              <Tone role={role} />{role?.label ?? "No role"}<ChevronDown size={17} aria-hidden="true" />
            </button>
          </h1>
        </div>
        {purpose ? <p className="tm-purpose">{purpose}</p> : null}
        <div className="tm-identity">
          <b>{member.name}</b><span className="tm-sep" />
          <StatusMark agent={member} />
          {member.harness ? <><span className="tm-sep" /><Harness agent={member} /></> : null}
          {identity.account !== undefined ? <span className="tm-acct">{"· \u00a0"}{identity.account ?? "No account"}</span> : null}
          <button type="button" className="tm-quiet tm-idbutton" aria-label="Identity details" title="Identity details" onClick={() => setDialog("identity")}>
            <MoreHorizontal size={17} aria-hidden="true" />
          </button>
        </div>
      </header>
      <nav className="tm-tabs" aria-label="Member details">
        {([
          ["role", "Role", Layers],
          ["access", "Access", Shield],
          ["work", "Work", ListChecks],
        ] as const).map(([id, label, Icon]) => (
          <button key={id} type="button" className="tm-tab" aria-pressed={tab === id} onClick={() => props.setTab(id)}>
            <Icon size={16} aria-hidden="true" />{label}{id === "work" ? <Count>{openTickets.length}</Count> : null}
          </button>
        ))}
        {others.length ? (
          <div className="tm-jump">
            <button type="button" className="tm-switcher" aria-label="Switch member" title="Switch member" onClick={props.onSwitch}>
              <span className="tm-stack">{others.map((a) => <MemberAvatar key={a.agentId} agent={a} />)}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </nav>
      {tab === "role" ? (
        <RoleTab {...props} skills={skills} tools={tools} changes={changes} busy={busy} writeError={dialog === "edit" ? null : writeError}
          onWrite={(item) => {
            if (item.channel === "hubGrants") {
              void writeHubGrant(item.name, !item.on);
              return;
            }
            const patch = flipWrite(projectId, member.agentId, item);
            if (patch) void write(patch);
          }}
          onApply={(input) => void write(input)}
          onHubGrant={(target) => void writeHubGrant(target, true)}
          onEdit={() => setDialog("edit")} onHistory={() => setDialog("history")} />
      ) : tab === "access" ? (
        <AccessTab access={access} member={member} role={role} projectName={projectName} />
      ) : (
        <WorkTab member={member} tickets={props.tickets} projectName={projectName} onOpenTicket={props.onOpenTicket} />
      )}
      {dialog === "identity" ? <IdentityDialog member={member} identity={identity} onClose={() => setDialog(null)} /> : null}
      {dialog === "roles" ? (
        <TeamDialog title={`Role for ${member.name}`} onClose={() => setDialog(null)}
          note={<>Choose which instructions, skills and tools this member inherits in {projectName}. Individual changes stay in place.</>}>
          <div className="lens-dialog-rows">{[...props.roles, null].map((to) => (
            <button key={to?.id ?? "none"} type="button" className="lens-dialog-row tm-chooser" data-chosen={(to?.id ?? null) === (role?.id ?? null) || undefined}
              onClick={() => {
                setDialog(null);
                if ((to?.id ?? null) !== (role?.id ?? null)) setAsk({ agent: member, from: role, to, returnTo: null });
              }}>
              <Tone role={to} />
              <span className="tm-grow">{to?.label ?? "No role"}<small>{to ? props.purposes[to.id] ?? "" : "Use project and agent defaults."}</small></span>
              {(to?.id ?? null) === (role?.id ?? null) ? <Check size={17} aria-hidden="true" /> : null}
            </button>
          ))}</div>
        </TeamDialog>
      ) : null}
      {dialog === "edit" ? (
        <EditInstructions key={read.state === "ready" ? instructionsMeta(read.read)?.versionId ?? "none" : "none"} {...props}
          write={write} busy={busy} error={writeError} conflict={conflict}
          onReload={() => { setWriteError(null); setConflict(false); props.reread(); }}
          onClose={() => { setWriteError(null); setConflict(false); setDialog(null); }} />
      ) : null}
      {dialog === "history" ? <InstructionsHistory member={member} projectName={projectName} read={read} onClose={() => setDialog(null)} /> : null}
      {ask ? (
        <SwitchDialog ask={ask} projectId={projectId} state={props.rolesState} ownJobs={[]} catalogue={props.rolesState.jobs}
          driver={driver} by={props.by ?? "you"} onClose={() => setAsk(null)} />
      ) : null}
    </>
  );
}

function IdentityDialog({ member, identity, onClose }: { member: RolesAgent; identity: ReturnType<typeof memberIdentity>; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <TeamDialog title={member.name} onClose={onClose}>
      <div className="tm-read"><Harness agent={member} /><span className="tm-grow" />{identity.account
        ? <span>{identity.account}</span>
        : <span className="tm-muted">{identity.account === null ? "No account" : "Account not available yet"}</span>}</div>
      <div className="tm-read">Member since<span className="tm-grow" />{identity.since != null
        ? <span>{sinceDate(identity.since)}</span>
        : <span className="tm-muted">Not available yet</span>}</div>
      <div className="tm-read">Support details<span className="tm-grow" /><span className="tm-muted"><CopyWord copied={copied} before="Copy for support" /></span>
        <button type="button" className="tm-quiet" aria-label="Copy details" title="Copy details"
          onClick={() => {
            const details = formatSupportDetails([["Agent ID", member.agentId]]);
            if (details) void navigator.clipboard?.writeText(details).then(() => setCopied(true), () => undefined);
          }}>
          <CopySign copied={copied} size={15} />
        </button>
      </div>
    </TeamDialog>
  );
}

// --- Role tab ---------------------------------------------------------------------

function RoleTab(props: MemberProps & {
  skills: TeamItem[];
  tools: TeamItem[];
  changes: TeamItem[];
  busy: boolean;
  writeError: string | null;
  onWrite: (item: TeamItem) => void;
  onApply: (input: RoleAgentConfigSetScopeInput) => void;
  onHubGrant: (target: string) => void;
  onEdit: () => void;
  onHistory: () => void;
}) {
  const { member, role, skills, tools, changes, library, busy, projectName } = props;
  const [filter, setFilter] = useState("");
  const [onOnly, setOnOnly] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const canWrite = Boolean(props.driver?.setAgentConfigScope) && props.read.state === "ready";
  const canWriteHub = Boolean(props.driver?.grantMcpAccess && props.driver?.revokeMcpAccess);
  const roleLimitations =
    props.read.state === "ready"
      ? (props.read.read.effective.roleDelivery?.limitations ?? [])
      : [];
  const warnings = toolWarnings(props.read.state === "ready" ? props.read.read : null, skills, tools, library, props.projectId, member.agentId);
  const visible = (items: TeamItem[]) => items.filter((item) =>
    item.name.toLowerCase().includes(filter.trim().toLowerCase()) && (!onOnly || item.on));
  const row = (item: TeamItem) => (
    <ItemRow
      key={`${item.channel}:${item.name}`}
      item={item}
      role={role}
      disabled={(item.channel === "hubGrants" ? !canWriteHub : !canWrite) || busy}
      onFlip={() => props.onWrite(item)}
    />
  );
  const warningRow = (w: ToolWarning) => (
    <WarningRow
      key={`w:${w.skill}:${w.tool}`}
      warning={w}
      disabled={
        (w.hubGrantTarget ? !canWriteHub || w.canGrantForAgent === false : !canWrite) || busy
      }
      onTurnOn={() => {
        if (w.hubGrantTarget) props.onHubGrant(w.hubGrantTarget);
        else if (w.write) props.onApply(w.write);
      }}
    />
  );
  const skillList = skillsShown(visible(skills), expanded, filter.trim() !== "" || onOnly);
  const hiddenWarnings = warnings.filter((w) => skillList.hidden.some((s) => s.name === w.skill));
  const toggle = (end: boolean) => (
    <button type="button" className={`tm-skills-more${end ? " tm-skills-end" : ""}`} aria-expanded={expanded} aria-controls="tm-skills-list"
      onClick={() => setExpanded((v) => !v)}>
      {skillList.toggle}<ChevronDown size={14} aria-hidden="true" />
    </button>
  );

  return (
    <>
      {roleLimitations.length > 0 ? (
        <div className="tm-caption" role="status" data-testid="team-role-delivery-limits">
          {roleLimitations.join(" ")}
        </div>
      ) : null}
      <div className="tm-cols">
        <ExtraInstructions {...props} />
        <section className="tm-panel tm-changes" aria-label={`Changes in ${projectName}`}>
          <div className="tm-paneltitle"><Shuffle size={17} aria-hidden="true" /><h2>Changes in {projectName}</h2><Count>{changes.length}</Count></div>
          {changes.length ? (
            <>
              <div>
                {changes.map((item) => (
                  <div key={`${item.channel}:${item.name}`} className="tm-delta">
                    <Badge item={item} />
                    <span className="tm-grow tm-name" title={item.name}>{item.name}</span>
                    <span className="tm-type">{item.channel === "skills" ? "Skill" : "MCP"}</span>
                    <button type="button" className="tm-quiet" aria-label={`Reset ${item.name}`} title={`Reset ${item.name}`}
                      disabled={!canWrite || busy} onClick={() => props.onWrite(item)}>
                      <RotateCcw size={15} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
              <p className="tm-caption">Only for {member.name} in this project.</p>
            </>
          ) : (
            <Empty icon={Check} title="No individual changes">Using the defaults for {member.name} and this project.</Empty>
          )}
        </section>
      </div>
      <div className="tm-libhead">
        <div>
          <h2>Skills &amp; tools</h2>
          <p className="tm-caption">Changes apply to {member.name} in {projectName} at the next launch.</p>
        </div>
        <div className="tm-bar">
          <label className="tm-search"><Search size={16} aria-hidden="true" />
            <input type="search" value={filter} onChange={(event) => { setFilter(event.target.value); setExpanded(false); }}
              placeholder="Filter skills and tools" aria-label="Filter skills and tools" />
          </label>
          <button type="button" className="tm-button tm-ghost" aria-pressed={onOnly} onClick={() => { setOnOnly((v) => !v); setExpanded(false); }}>
            {onOnly ? <Check size={14} aria-hidden="true" /> : <ListChecks size={14} aria-hidden="true" />}On only
          </button>
        </div>
      </div>
      {props.writeError ? <p className="tm-error" role="alert">{props.writeError}</p> : null}
      {props.read.state === "error" ? <p className="tm-error" role="alert">Could not read {member.name}&apos;s setup: {props.read.message}</p> : null}
      <div className="tm-pair tm-library">
        <section className="tm-panel tm-lib" aria-label="Skills">
          <div className="tm-paneltitle">
            <Sparkle size={17} aria-hidden="true" /><h2>Skills</h2><Count>{skills.filter((s) => s.on).length} on</Count>
            {skillList.overflow ? toggle(false) : null}
          </div>
          <div id="tm-skills-list">
            {skillList.shown.length ? skillList.shown.flatMap((item) => [row(item), ...warnings.filter((w) => w.skill === item.name).map(warningRow)])
              : <div className="tm-empty">No matches</div>}
          </div>
          {hiddenWarnings.map(warningRow)}
          {skillList.overflow && expanded ? toggle(true) : null}
        </section>
        <section className="tm-panel tm-lib" aria-label="MCP tools">
          <div className="tm-paneltitle"><Plug size={17} aria-hidden="true" /><h2>MCP tools</h2><Count>{tools.filter((t) => t.on).length} on</Count></div>
          {visible(tools).length ? visible(tools).map(row) : <div className="tm-empty">No matches</div>}
        </section>
      </div>
    </>
  );
}

function Badge({ item }: { item: TeamItem }) {
  return item.on
    ? <span className="tm-state" data-delta="add" title={`Added here`}><Plus size={13} aria-hidden="true" /></span>
    : <span className="tm-state" data-delta="rem" title={`Off here`}><Minus size={13} aria-hidden="true" /></span>;
}

const SOURCE_LABEL = { library: "Library", role: "Role", agent: "Agent", here: "Here", project: "Project", default: "Default" } as const;

function Source({ item, role }: { item: TeamItem; role: JobRoleDefinition | null }) {
  const key = item.state === "agentoff" ? "agent" : item.state === "added" || item.state === "removed" ? "here" : item.tag;
  const title = key === "role" ? `From ${role?.label ?? "the role"}` : key === "here" ? "Changed for this member here" : key === "library" ? "Available in the library" : undefined;
  return (
    <span className="tm-source" data-source={key} title={title}>
      {key === "role" ? <i className="tm-dot" style={{ "--tm-tone": jobRoleColorVar(role?.color) } as CSSProperties} /> : null}
      {SOURCE_LABEL[key]}
    </span>
  );
}

function ItemRow({ item, role, disabled, onFlip }: { item: TeamItem; role: JobRoleDefinition | null; disabled: boolean; onFlip: () => void }) {
  return (
    <div className="tm-librow" data-on={item.on || undefined} data-testid={`team-item-${item.name}`}>
      <span className="tm-grow tm-label">
        {item.state === "added" || item.state === "removed" ? <Badge item={item} /> : null}
        {item.name}
        {item.locked ? <Lock size={12} aria-hidden="true" /> : null}
      </span>
      <Source item={item} role={role} />
      <button type="button" className="tm-sw" role="switch" aria-checked={item.on}
        aria-label={item.locked ? `${item.name} · Always on` : item.name}
        title={item.locked ? "Always on" : undefined} disabled={item.locked || disabled} onClick={onFlip} />
    </div>
  );
}

function WarningRow({ warning, disabled, onTurnOn }: { warning: ToolWarning; disabled: boolean; onTurnOn: () => void }) {
  const hasAction = Boolean(warning.hubGrantTarget || warning.write);
  return (
    <div className="tm-note" role="note" data-testid={`team-warning-${warning.skill}-${warning.tool}`}>
      <Plug size={15} aria-hidden="true" />
      <span className="tm-grow">{warning.skill} uses {warning.tool}.{hasAction ? "" : ` ${warning.tool} is not installed.`}</span>
      {hasAction ? <button type="button" className="tm-button" disabled={disabled} onClick={onTurnOn}>Turn on</button> : null}
    </div>
  );
}

// --- Extra instructions -----------------------------------------------------

function ExtraInstructions(props: MemberProps & { busy: boolean; onEdit: () => void; onHistory: () => void }) {
  const { member, role, projectName, read } = props;
  const text = read.state === "ready" ? memberInstructions(read.read) : undefined;
  const meta = read.state === "ready" ? instructionsMeta(read.read) : undefined;
  const available = text !== undefined && Boolean(props.driver?.setAgentConfigScope);
  return (
    <section className="tm-panel tm-brief" aria-label="Extra instructions">
      <div className="tm-paneltitle">
        <PanelRight size={17} aria-hidden="true" /><h2>Extra instructions</h2><span className="tm-grow" />
        {available ? (
          <button type="button" className="tm-button" disabled={props.busy} onClick={props.onEdit}>
            {text ? <Pencil size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}{text ? "Edit" : "Add"}
          </button>
        ) : null}
      </div>
      <p className="tm-caption">
        Only for {member.name} in {projectName}. {role ? "Added after the role instructions." : "No role assigned."}
      </p>
      {read.state === "loading" ? <p className="tm-extra-empty">Reading…</p>
        : !available ? <p className="tm-extra-empty">Extra instructions are not available yet.</p>
          : text ? <p className="tm-extra-copy" data-testid="team-extra-instructions">{text}</p>
            : <p className="tm-extra-empty">{role ? "Using the role instructions as written." : "No extra instructions yet."}</p>}
      {available && meta ? (
        <div className="tm-meta" data-testid="team-extra-meta">
          <span>{meta.by} · {relativeTime(meta.at)}</span>
          <span className="tm-grow" />
          <button type="button" className="tm-quiet" aria-label={`Extra instruction history for ${member.name}`}
            title={`Extra instruction history for ${member.name}`} onClick={props.onHistory}>
            <History size={15} aria-hidden="true" />History · v{meta.seq}
          </button>
        </div>
      ) : text && meta === undefined ? (
        <div className="tm-meta">
          <span className="tm-grow" />
          <span><History size={15} aria-hidden="true" />History not available yet</span>
        </div>
      ) : null}
    </section>
  );
}

function EditInstructions(props: MemberProps & {
  write: (input: RoleAgentConfigSetScopeInput) => Promise<boolean>;
  busy: boolean;
  error: string | null;
  conflict: boolean;
  onReload: () => void;
  onClose: () => void;
}) {
  const { member, role, projectName, read } = props;
  const mentionControl = useDocumentNoteMentions(props.projectId || null).control;
  const original = (read.state === "ready" ? memberInstructions(read.read) : null) ?? "";
  const meta = read.state === "ready" ? instructionsMeta(read.read) : undefined;
  const [draft, setDraft] = useState(original);
  // A backend gets the version this edit replaces, so a change made
  // elsewhere meanwhile is refused instead of overwritten.
  const guard = meta === undefined ? undefined : { expected: meta?.versionId ?? null, ...(props.by ? { author: props.by } : {}) };
  const input = instructionsWrite(props.projectId, member.agentId, original, draft, guard);
  return (
    <TeamDialog title="Extra instructions" onClose={props.onClose} closeDisabled={props.busy}
      footer={<>
        <Button variant="ghost" disabled={props.busy} onClick={props.onClose}>Cancel</Button>
        {props.conflict ? (
          <Button variant="primary" onClick={props.onReload}>Reload</Button>
        ) : (
          <Button variant="primary" disabled={!input || props.busy}
            onClick={() => { if (input) void props.write(input).then((ok) => { if (ok) props.onClose(); }); }}>
            {props.busy ? "Saving…" : input?.clearInstructions ? "Clear instructions" : "Save"}
          </Button>
        )}
      </>}>
      <div className="tm-extra-member">
        <MemberAvatar agent={member} /><b>{member.name}</b><span>{projectName} · {role?.label ?? "No role"}</span>
      </div>
      <p className="tm-caption">
        {role ? "This prompt follows the shared role instructions. " : ""}Only {member.name} will receive it in {projectName} at the next launch.
      </p>
      <MentionField
        className="tm-textarea"
        label="Extra instructions"
        autoFocus
        autoGrow={false}
        showStatus={false}
        rows={4}
        value={draft}
        control={mentionControl}
        placeholder={`What else should ${member.name} do in this project?`}
        onChange={(next) => setDraft(next)}
      />
      {props.conflict ? (
        <p className="tm-error" role="alert">Changed elsewhere since you opened this. Reload to see the latest before saving.</p>
      ) : props.error ? <p className="tm-error" role="alert">{props.error}</p> : null}
    </TeamDialog>
  );
}

/** Every saved version of the member's extra instructions, newest first and
 * open, as team design draws it. Read only: draws no restore. */
function InstructionsHistory({ member, projectName, read, onClose }: { member: RolesAgent; projectName: string; read: Read; onClose: () => void }) {
  const versions = read.state === "ready" ? instructionsHistory(read.read) : [];
  return (
    <TeamDialog title="Extra instruction history" note={<>{member.name} · {projectName}</>} onClose={onClose}>
      {versions.map((v, i) => (
        <details key={v.id} className="tm-history" open={i === 0} data-testid={`team-history-v${v.seq}`}>
          <summary>v{v.seq} · {v.by} · {relativeTime(v.at)}</summary>
          <p className="tm-pre">{v.body || "Extra instructions cleared"}</p>
        </details>
      ))}
    </TeamDialog>
  );
}

// --- Access tab (read only, D-119a) ---------------------------------------------------

function basename(path: string) {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function AccessTab({ access, member, role, projectName }: { access: TeamAccessSummary | null | "unavailable"; member: RolesAgent; role: JobRoleDefinition | null; projectName: string }) {
  if (access === null) return <section className="tm-panel"><p className="tm-caption">Reading access…</p></section>;
  if (access === "unavailable") {
    return <section className="tm-panel"><Empty icon={Shield} title="Access is not available yet.">Lens shows what {member.name} can reach once the runtime reports it.</Empty></section>;
  }
  const item = (name: string, a: { tag: TeamItem["tag"]; state: TeamItem["state"] }): TeamItem =>
    ({ name, channel: "skills", tag: a.tag, state: a.state, on: a.state === "on" || a.state === "added", locked: true });
  return (
    <>
      <div className="tm-pair">
        <Panel icon={Folder} title="Folders" count={access.folders.length}>
          {access.folders.map((f) => (
            <div key={f.path} className="tm-read tm-folderrow" title={f.note}>
              <Folder size={17} aria-hidden="true" />
              <span>{basename(f.path)}</span>
              <span className="tm-path"><Source item={item(f.path, f)} role={role} />{f.path}</span>
              <span className="tm-status"><i className="tm-dot" data-s="work" />{f.mode === "rw" ? "Read & write" : "Read"}</span>
            </div>
          ))}
        </Panel>
        <Panel icon={Shield} title="Permissions" count={access.permissions.length}>
          {access.permissions.map((p) => {
            const it = item(p.name, p);
            return (
              <div key={p.name} className="tm-read" data-testid={`team-permission-${p.name}`}>
                <Shield size={17} aria-hidden="true" />
                <span className="tm-grow tm-path">{p.name}{p.note ? <small>{p.note}</small> : null}</span>
                <Source item={it} role={role} />
                <span className="tm-status"><i className="tm-dot" data-s={it.on ? "work" : "idle"} />{it.on ? "On" : "Off"}</span>
              </div>
            );
          })}
        </Panel>
      </div>
      <p className="tm-together tm-caption tm-readonly" title={access.notice ?? undefined}>
        <Eye size={15} aria-hidden="true" />Read only · Access reported for {member.name} in {projectName}.
      </p>
    </>
  );
}

// --- Work tab -------------------------------------------------------------------------

function memberTickets(tickets: readonly TeamTicket[] | null, member: RolesAgent): TeamTicket[] {
  if (!tickets) return [];
  const name = member.name.toLowerCase();
  const order: Record<WorkState, number> = { work: 0, review: 1, blocked: 2, todo: 3, done: 4 };
  return tickets
    .filter((t) => t.assignee?.id === member.agentId || t.assignee?.id?.toLowerCase() === name)
    .filter((t) => workState(t.status) !== null)
    .sort((a, b) => order[workState(a.status)!] - order[workState(b.status)!] || b.updatedAt - a.updatedAt);
}

function when(at: number, now = new Date()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Yesterday ${time}`;
  if (diff < 7) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${time}`;
}

function WorkTab({ member, tickets, projectName, onOpenTicket }: { member: RolesAgent; tickets: readonly TeamTicket[] | null; projectName: string; onOpenTicket?: (id: string) => void }) {
  const mine = memberTickets(tickets, member);
  const shown = [...mine.filter((t) => workState(t.status) !== "done"), ...mine.filter((t) => workState(t.status) === "done").slice(0, 3)];
  const sessions = mine.filter((t) => t.sessionId).slice(0, 8);
  return (
    <div className="tm-pair">
      <Panel icon={ListChecks} title="Current work" count={mine.filter((t) => workState(t.status) !== "done").length}>
        {tickets === null ? <Empty icon={ListChecks} title="The board is not available yet.">Assigned work will appear here.</Empty>
          : shown.length ? shown.map((t) => {
            const s = workState(t.status)!;
            return (
              <button key={t.id} type="button" className="tm-task" onClick={() => onOpenTicket?.(t.id)}>
                <i className="tm-dot" data-s={s} />
                <span className="tm-grow">{t.title}</span>
                <span className="tm-status">{WORK_LABEL[s]}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            );
          }) : <Empty icon={Check} title="No tickets">Nothing assigned in {projectName}. Assigned work will appear here.</Empty>}
      </Panel>
      <Panel icon={Terminal} title="Sessions" count={sessions.length}>
        {sessions.length ? sessions.map((t) => {
          const s = t.sessionId === member.sessionId && member.online ? "live" : t.lastAgentError ? "failed" : "ended";
          return (
            <button key={t.id} type="button" className="tm-task" onClick={() => onOpenTicket?.(t.id)}>
              <i className="tm-dot" data-s={s} />
              <span className="tm-grow">{t.title}<small>{when(t.lastAgentEventAt ?? t.updatedAt)}</small></span>
              <span className="tm-status">{s === "live" ? "Running" : s === "failed" ? "Failed" : "Ended"}</span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          );
        }) : <Empty icon={Terminal} title="No sessions">Sessions for this project will appear here.</Empty>}
      </Panel>
    </div>
  );
}

