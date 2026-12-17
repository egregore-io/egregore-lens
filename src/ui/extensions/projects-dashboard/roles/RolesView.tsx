import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRight, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import { Identicon } from "@/ui/design/primitives/display";
import {
  JOB_ROLE_COLORS,
  JOB_ROLE_ICONS,
  JobRoleIcon,
  jobRoleColorVar,
} from "@/ui/design/patterns/badges/jobRoleVisuals";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  addProjectJobRole,
  deleteProjectJobRole,
  resetProjectJobRoles,
  resolveProjectJobRole,
  updateProjectJobRole,
  useProjectJobRoles,
  type JobRoleDefinition,
} from "@/ui/extensions/host";
import {
  BASE_SKILL,
  addBaseSkill,
  addRoleSkill,
  bootLine,
  hydrateProjectRoles,
  removeBaseSkill,
  removeRoleSkill,
  resolveEffectiveProjectMemberRole,
  roleSetup,
  roleSkillFile,
  setProjectMemberRole,
  syncProjectMemberRoles,
  useProjectRoles,
  type ProjectJobRow,
  type RoleAgentDriver,
  type RoleJob,
} from "@/ui/extensions/host";
import { BootLine, RoleSwatch, SectionHead, SkillSection, type SkillLibrary } from "./RoleParts";
import { RoleJobsSection } from "./RoleJobs";
import { AgentsPane, type RolesAgent } from "./RolesAgents";
import { SkillFilePanel } from "./SkillFilePanel";
import { TeamRulesPanel } from "./TeamRulesPanel";
import { LooseBundlePanel } from "./LooseBundlePanel";
import { BASE_SKILL_STARTING_TEXT, roleSkillStartingText } from "./rolesFormat";
import "./roles.css";

type Selection = "team" | "base" | "agents" | string;

function useSkillLibrary(driver: RoleAgentDriver | null): SkillLibrary {
  const [library, setLibrary] = useState<SkillLibrary>({ state: "loading" });
  useEffect(() => {
    if (!driver?.listSkills) {
      setLibrary({ state: "unavailable", reason: "The skill library is read through the Nexus plugin, which is not running." });
      return;
    }
    let live = true;
    setLibrary({ state: "loading" });
    driver.listSkills().then(
      (skills) => { if (live) setLibrary({ state: "ready", skills }); },
      (error) => {
        if (live) setLibrary({ state: "unavailable", reason: `Could not read this machine's skills: ${humanErrorMessage(error, "Please try again.")}` });
      },
    );
    return () => { live = false; };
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
      (next) => { if (live) setRows(next); },
      () => { if (live) setRows(null); },
    );
    return () => { live = false; };
  }, [driver, projectId, key]);
  return rows;
}

function nextRoleLabel(roles: readonly JobRoleDefinition[]): string {
  const taken = new Set(roles.map((role) => role.label.toLowerCase()));
  if (!taken.has("new role")) return "New role";
  let n = 2;
  while (taken.has(`new role ${n}`)) n += 1;
  return `New role ${n}`;
}

function LookPicker({ projectId, role }: { projectId: string; role: JobRoleDefinition }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="lens-roles-swatch-btn" aria-label={`Change ${role.label}'s icon and colour`} title="Change icon and colour">
          <RoleSwatch role={role} large />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="lens-roles-pop" aria-label="Icon and colour">
        <div className="lens-roles-pop-title">Colour</div>
        <div className="lens-roles-grid">
          {JOB_ROLE_COLORS.map((color) => (
            <button
              key={color.id}
              type="button"
              className="lens-roles-hue"
              aria-label={`${color.label} colour`}
              aria-pressed={role.color === color.id}
              style={{ backgroundColor: color.token }}
              onClick={() => updateProjectJobRole(projectId, role.id, { color: color.id })}
            />
          ))}
        </div>
        <div className="lens-roles-pop-title">Icon</div>
        <div className="lens-roles-grid">
          {JOB_ROLE_ICONS.map((icon) => (
            <button
              key={icon.id}
              type="button"
              className="lens-roles-ico"
              aria-label={`${icon.label} icon`}
              aria-pressed={role.icon === icon.id}
              style={{ color: role.icon === icon.id ? jobRoleColorVar(role.color) : undefined }}
              onClick={() => updateProjectJobRole(projectId, role.id, { icon: icon.id })}
            >
              <JobRoleIcon icon={icon.id} size={13} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function RoleTitle({
  projectId,
  role,
  renaming,
  setRenaming,
}: {
  projectId: string;
  role: JobRoleDefinition;
  renaming: boolean;
  setRenaming: (on: boolean) => void;
}) {
  const [value, setValue] = useState(role.label);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setValue(role.label);
    setError(null);
    if (renaming) requestAnimationFrame(() => input.current?.select());
  }, [renaming, role.label]);
  function commit() {
    const next = value.trim();
    if (next && next !== role.label) {
      try {
        updateProjectJobRole(projectId, role.id, { label: next });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    setRenaming(false);
  }
  function onKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") commit();
    if (event.key === "Escape") setRenaming(false);
  }
  if (renaming) {
    return (
      <>
        <input
          ref={input}
          className="lens-roles-rename"
          aria-label="Role name"
          value={value}
          autoFocus
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={onKey}
          onBlur={commit}
        />
        {error ? <p className="lens-roles-error" role="alert">{error}</p> : null}
      </>
    );
  }
  return (
    <h1 className="lens-roles-title">
      {role.label}
      <Button size="icon-xs" variant="quiet" aria-label={`Rename ${role.label}`} title="Rename" onClick={() => setRenaming(true)}>
        <Pencil size={12} aria-hidden="true" />
      </Button>
    </h1>
  );
}

/**
 * The Control Center's Roles tab body for one project (T-646). The role list
 * is the shared catalogue; skills, Jobs and skill files are this project's.
 * A role only preloads; it never changes what an agent may do.
 */
export function RolesView({
  projectId,
  projectName,
  agents: rawAgents,
  driver,
  by = "you",
}: {
  projectId: string;
  projectName: string;
  agents: readonly RolesAgent[];
  driver: RoleAgentDriver | null;
  by?: string;
}) {
  const roles = useProjectJobRoles(projectId);
  const state = useProjectRoles(projectId);
  useEffect(() => {
    void hydrateProjectRoles(projectId);
  }, [projectId]);
  useEffect(() => {
    if (!driver?.readAgentConfig || !projectId) return;
    let live = true;
    driver.readAgentConfig({ project: projectId }).then(
      (read) => {
        if (!live || read.projectMembers === undefined) return;
        syncProjectMemberRoles(projectId, read.projectMembers[projectId] ?? {});
      },
      () => undefined,
    );
    return () => { live = false; };
  }, [driver, projectId]);
  const agents = useMemo(
    () =>
      rawAgents.map((agent) => {
        const eff = resolveEffectiveProjectMemberRole(state, agent.agentId, agent.jobRole);
        return eff.memberPresent
          ? { ...agent, jobRole: eff.effectiveRoleId, memberPresent: true }
          : { ...agent, jobRole: eff.effectiveRoleId, memberPresent: agent.memberPresent ?? false };
      }),
    [rawAgents, state],
  );
  const [selection, setSelection] = useState<Selection>("base");
  const [renaming, setRenaming] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const library = useSkillLibrary(driver);
  const jobRows = useProjectJobRows(driver, projectId, agents.map((agent) => agent.name));

  const roleOf = useMemo(() => (agent: RolesAgent): JobRoleDefinition | null => {
    const resolved = resolveProjectJobRole(projectId, agent.jobRole, { roles });
    return resolved && !resolved.custom ? roles.find((role) => role.id === resolved.id) ?? null : null;
  }, [projectId, roles]);
  const holders = (roleId: string) => agents.filter((agent) => roleOf(agent)?.id === roleId);
  const noRole = agents.filter((agent) => !roleOf(agent));

  const catalogue = useMemo<RoleJob[]>(() => {
    const out: RoleJob[] = [...state.jobs];
    for (const row of jobRows ?? []) {
      if (!out.some((job) => job.name === row.name)) out.push({ name: row.name, kind: row.kind, when: row.when, summary: row.summary });
    }
    return out;
  }, [jobRows, state.jobs]);
  const ownJobsOf = (agent: RolesAgent) =>
    (jobRows ?? []).filter((row) => row.target === agent.name).map((row) => row.name);

  const selectedRole = selection !== "team" && selection !== "base" && selection !== "agents"
    ? roles.find((role) => role.id === selection) ?? null
    : null;
  useEffect(() => {
    if (selection !== "team" && selection !== "base" && selection !== "agents" && !selectedRole) setSelection("base");
  }, [selection, selectedRole]);
  const shownSelection = useRef(selection);
  useEffect(() => {
    if (shownSelection.current === selection) return;
    shownSelection.current = selection;
    setStatus(null);
  }, [selection]);

  function addRole() {
    const role = addProjectJobRole(projectId, { label: nextRoleLabel(roles), icon: "tag", color: JOB_ROLE_COLORS[roles.length % (JOB_ROLE_COLORS.length - 1)].id });
    setSelection(role.id);
    setRenaming(true);
  }

  async function removeRole(role: JobRoleDefinition) {
    const held = holders(role.id);
    deleteProjectJobRole(projectId, role.id);
    setSelection("agents");
    if (driver) {
      // Each holder is cleared inside THIS project only, fenced on the role
      // this page showed; one changed elsewhere meanwhile is left alone.
      await Promise.allSettled(held.map(async (agent) => {
        if (!agent.gatewayUrl) return;
        await driver.setJobRole(
          { agentId: agent.agentId, name: agent.name, gatewayUrl: agent.gatewayUrl },
          null,
          {
            expected: agent.jobRole,
            projectId,
            expectedMemberPresent: agent.memberPresent ?? false,
          },
        );
        setProjectMemberRole(projectId, agent.agentId, null);
      }));
    }
    setStatus(held.length
      ? `Deleted ${role.label}. ${held.map((a) => a.name).join(", ")} now ${held.length > 1 ? "have" : "has"} no role.`
      : `Deleted ${role.label}.`);
  }

  const nav = (
    <nav className="lens-roles-nav" aria-label="Roles">
      <div className="lens-roles-nav-head">Every agent</div>
      <button type="button" className="lens-roles-item" aria-current={selection === "team" ? "page" : undefined} onClick={() => setSelection("team")}>
        <RoleSwatch kind="base" />
        <span className="lens-roles-item-label">Team rules</span>
        <span className="lens-roles-item-count">global</span>
      </button>
      <button type="button" className="lens-roles-item" aria-current={selection === "base" ? "page" : undefined} onClick={() => setSelection("base")}>
        <RoleSwatch kind="base" />
        <span className="lens-roles-item-label">Base skill</span>
        <span className="lens-roles-item-count">{agents.length}</span>
      </button>
      <button type="button" className="lens-roles-item" aria-current={selection === "agents" ? "page" : undefined} onClick={() => setSelection("agents")}>
        <RoleSwatch kind="none" />
        <span className="lens-roles-item-label">Agents</span>
        {noRole.length ? <span className="lens-roles-item-count" title={`${noRole.length} with no role`}>{noRole.length} no role</span> : null}
      </button>
      <div className="lens-roles-nav-head">
        Roles <span className="lens-roles-count">{roles.length}</span>
        <span className="lens-roles-spacer" />
        <Button size="icon-xs" variant="quiet" aria-label="Add a role" title="Add a role" onClick={addRole}>
          <Plus size={12} aria-hidden="true" />
        </Button>
      </div>
      {roles.map((role) => (
        <button
          key={role.id}
          type="button"
          className="lens-roles-item"
          aria-current={selection === role.id ? "page" : undefined}
          onClick={() => {
            setSelection(role.id);
            setRenaming(false);
          }}
        >
          <RoleSwatch role={role} />
          <span className="lens-roles-item-label">{role.label}</span>
          {holders(role.id).length ? <span className="lens-roles-item-count">{holders(role.id).length}</span> : null}
        </button>
      ))}
      <button
        type="button"
        className="lens-roles-reset"
        onClick={() => {
          resetProjectJobRoles(projectId);
          setStatus("Roles reset to the nine defaults.");
        }}
      >
        Reset to the nine defaults
      </button>
    </nav>
  );

  let detail;
  if (selection === "team") {
    detail = (
      <>
        <div className="lens-roles-head">
          <RoleSwatch kind="base" large />
          <div className="lens-roles-head-mid">
            <h1 className="lens-roles-title">Team rules</h1>
            <p className="lens-roles-sub">
              Standing instructions shared by every agent across every project. Tracked once in a single .md file on disk; changes load on each agent&apos;s next boot.
            </p>
          </div>
        </div>
        <TeamRulesPanel />
      </>
    );
  } else if (selection === "agents") {
    detail = (
      <AgentsPane
        projectId={projectId}
        projectName={projectName}
        agents={agents}
        roles={roles}
        roleOf={roleOf}
        state={state}
        ownJobsOf={ownJobsOf}
        catalogue={catalogue}
        driver={driver}
        by={by}
        onStatus={setStatus}
      />
    );
  } else if (selectedRole) {
    const role = selectedRole;
    const setup = roleSetup(state, role.id);
    const held = holders(role.id);
    detail = (
      <>
        <div className="lens-roles-head">
          <LookPicker projectId={projectId} role={role} />
          <div className="lens-roles-head-mid">
            <RoleTitle projectId={projectId} role={role} renaming={renaming} setRenaming={setRenaming} />
            <p className="lens-roles-sub">A role never limits what an agent can do. It only preloads these skills.</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            title={held.length ? `${held.length} agent${held.length > 1 ? "s" : ""} will have no role` : "No agents have this role"}
            onClick={() => void removeRole(role)}
          >
            <Trash2 size={12} aria-hidden="true" /> Delete
          </Button>
        </div>
        <BootLine label={`A ${role.label} is sent`} line={bootLine(state, role.id)} />
        <SkillSection
          title={`Skills this role preloads in ${projectName}`}
          locked={[{ name: roleSkillFile(role.id), description: "This role's own skill file, edited below", tip: "Always loaded with this role" }]}
          skills={setup.skills}
          library={library}
          removeLabel="Stop preloading. The agent can still load it itself."
          onAdd={(name) => addRoleSkill(projectId, role.id, name)}
          onRemove={(name) => removeRoleSkill(projectId, role.id, name)}
        />
        <RoleJobsSection
          projectId={projectId}
          projectName={projectName}
          roleId={role.id}
          roleLabel={role.label}
          setup={setup}
          catalogue={catalogue}
        />
        <p className="lens-roles-note">
          Skills are on top of the base skill and what every agent preloads (
          {[BASE_SKILL, ...state.baseSkills].join(", ")}).
        </p>
        <SkillFilePanel
          projectId={projectId}
          name={roleSkillFile(role.id)}
          defaultBody={roleSkillStartingText(role.id, role.label)}
        />
        <LooseBundlePanel
          scope={`role:${role.id}`}
          title="Default MCP & Hub tools"
          subtitle="Bundled loosely for convenience, not shackles — agents inherit these defaults on next boot and can add, override, or deny tools individually without leaving this role."
          projectId={projectId}
          roleId={role.id}
          driver={driver}
        />
        <SectionHead title="Agents with this role" count={held.length}>
          <Button size="sm" variant="outline" onClick={() => setSelection("agents")}>
            Assign <ArrowRight size={12} aria-hidden="true" />
          </Button>
        </SectionHead>
        {held.length ? (
          <div className="lens-roles-who">
            {held.map((agent) => (
              <span key={agent.agentId} className="lens-roles-who-agent">
                <Identicon seed={agent.name} className="lens-roles-avatar" />
                {agent.name}
              </span>
            ))}
          </div>
        ) : (
          <p className="lens-roles-empty">No agent has this role yet.</p>
        )}
      </>
    );
  } else {
    detail = (
      <>
        <div className="lens-roles-head">
          <RoleSwatch kind="base" large />
          <div className="lens-roles-head-mid">
            <h1 className="lens-roles-title">Base skill</h1>
            <p className="lens-roles-sub">Every agent in {projectName} loads this on boot, with or without a role.</p>
          </div>
        </div>
        <BootLine label="An agent with no role is sent" line={bootLine(state, null)} />
        <SkillFilePanel projectId={projectId} name={BASE_SKILL} defaultBody={BASE_SKILL_STARTING_TEXT} />
        <SkillSection
          title="Also preloaded for every agent"
          locked={[{ name: BASE_SKILL, description: "The base skill: how agents work in a Lens project", tip: "Always loaded in this project" }]}
          skills={state.baseSkills}
          library={library}
          removeLabel="Stop preloading. Applies the next time an agent loads its skills."
          onAdd={(name) => addBaseSkill(projectId, name)}
          onRemove={(name) => removeBaseSkill(projectId, name)}
        />
      </>
    );
  }

  return (
    <div className="lens-roles-scope" data-testid="project-roles-tab">
      <div className="lens-roles">
      {nav}
      <div className="lens-roles-detail">
        {status ? (
          <p className="lens-roles-status" role="status">{status}</p>
        ) : null}
        {detail}
      </div>
      </div>
    </div>
  );
}
