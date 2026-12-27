// Projects: the agent's memberships, one role per project, and what each
// project assigns. Changing one project never touches another, and a role
// never grants a tool.
import { useEffect, useState } from "react";
import { ChevronDown, Layers, Plus } from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import { hydrateProjectJobRoles, resolveProjectJobRole, useProjectJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import type { NexusMember } from "../../model";
import { Switch } from "../kit";
import type { AgentProjects } from "./profileData";
import { membershipLabel, projectSkillDetail, toolTitle, type CatalogId, type Membership, type SkillCard } from "./profileModel";
import { ConfirmDialog, Heading, Note, ProfileDialog, Row, Verdict } from "./ProfileParts";
import { NEED_STATE } from "./toolStates";

export function MembershipRows({ projects, onEdit }: { projects: AgentProjects; onEdit: (m: Membership) => void }) {
  if (projects.rows === undefined) return <Note>Reading projects…</Note>;
  if (projects.rows === null) return <Note>Project memberships are not available from this Gateway yet.</Note>;
  if (!projects.rows.length) return <Note>Not a member of any project.</Note>;
  return (
    <div data-testid="nexus-profile-memberships">
      {projects.rows.map((m) => (
        <div key={m.projectId} className="nx-pf-member">
          <Row
            icon={<Layers size={17} />}
            title={membershipLabel(m)}
            detail={m.current ? "Current project" : undefined}
            testId={`nexus-profile-project-${m.projectId}`}
            end={
              <button
                type="button"
                className="nx-pf-tag"
                aria-label={`Edit role in ${membershipLabel(m)}`}
                aria-haspopup="dialog"
                disabled={!projects.canWrite || projects.busy}
                onClick={() => onEdit(m)}
              >
                {projects.roleLabel(m)}
                <ChevronDown size={13} aria-hidden="true" />
              </button>
            }
          />
        </div>
      ))}
    </div>
  );
}

/** Pick one project's role for this agent, or add the agent to a project. */
export function RoleDialog({
  member,
  projects,
  membership,
  onClose,
}: {
  member: NexusMember;
  projects: AgentProjects;
  /** Null to add a project. */
  membership: Membership | null;
  onClose: () => void;
}) {
  const open = projects.all.filter((p) => !projects.rows?.some((r) => r.projectId === p.id));
  const [projectId, setProjectId] = useState(membership?.projectId ?? open[0]?.id ?? "");
  const [roleId, setRoleId] = useState<string | null>(
    membership ? resolveProjectJobRole(membership.projectId, membership.roleId)?.id ?? null : null);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const roles = useProjectJobRoles(projectId);
  useEffect(() => {
    if (projectId) void hydrateProjectJobRoles(projectId).catch(() => undefined);
  }, [projectId]);
  const before = membership ? resolveProjectJobRole(membership.projectId, membership.roleId)?.id ?? null : null;
  const run = async (task: () => Promise<string | null | void>) => {
    setBusy(true);
    setError(null);
    try {
      const note = await task();
      if (note) setWarning(note);
      else onClose();
    } catch (cause) {
      setError(humanErrorMessage(cause, "Nothing was changed. Try again."));
      setRemoving(false);
    } finally {
      setBusy(false);
    }
  };
  if (removing && membership)
    return (
      <ConfirmDialog
        title={`Remove from ${membershipLabel(membership)}?`}
        body={`${member.name} loses its role and project skills there. The agent and its other projects are not changed.`}
        confirm={busy ? "Removing…" : "Remove"}
        takesAway
        busy={busy}
        onConfirm={() => void run(() => projects.remove(membership))}
        onClose={() => setRemoving(false)}
      />
    );
  return (
    <ProfileDialog
      title={membership ? `Role in ${membershipLabel(membership)}` : "Add project"}
      onClose={onClose}
      testId="nexus-profile-role"
      note={membership ? <>Only {membershipLabel(membership)} changes. {member.name} gets one message about it.</> : undefined}
      footer={
        warning ? (
          <Button variant="primary" onClick={onClose}>Done</Button>
        ) : (
          <>
            {membership ? (
              <Button variant="ghost" data-side="start" disabled={busy} onClick={() => setRemoving(true)}>Remove project</Button>
            ) : null}
            <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={busy || !projectId || (membership !== null && roleId === before)}
              onClick={() => void run(() => (membership ? projects.setRole(membership, roleId) : projects.add(projectId, roleId)))}
            >
              {busy ? "Saving…" : membership ? "Save role" : "Add project"}
            </Button>
          </>
        )
      }
    >
      {membership ? null : open.length ? (
        <label className="nx-pf-field">
          Project
          <Select value={projectId} onChange={(e) => { setProjectId(e.currentTarget.value); setRoleId(null); }}>
            {open.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </label>
      ) : (
        <Note>{projects.all.length ? "Already a member of every project." : "No projects to add."}</Note>
      )}
      <div role="radiogroup" aria-label="Role" className="nx-pf-options">
        {[...roles.map((r) => ({ id: r.id as string | null, label: r.label })), { id: null, label: "No role" }].map((r) => (
          <label key={r.id ?? "none"} className="nx-pf-option">
            <input
              type="radio"
              name="nexus-profile-role"
              checked={roleId === r.id}
              disabled={busy || Boolean(warning)}
              onChange={() => setRoleId(r.id)}
            />
            {r.label}
            {membership && r.id === before ? <small>Current</small> : null}
          </label>
        ))}
      </div>
      {error ? <Note alert>{error}</Note> : null}
      {warning ? <Note alert>{warning}</Note> : null}
    </ProfileDialog>
  );
}

export function ProjectsTab({
  member,
  projects,
  cards,
  onEdit,
  onAdd,
  onOpen,
}: {
  member: NexusMember;
  projects: AgentProjects;
  cards: readonly SkillCard[] | null;
  onEdit: (m: Membership) => void;
  onAdd: () => void;
  onOpen: (id: CatalogId) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <div data-testid="nexus-profile-projects">
      <Heading
        extra={
          <Button variant="outline" size="sm" disabled={!projects.canWrite || projects.busy || !projects.rows} onClick={onAdd}>
            <Plus size={14} aria-hidden="true" />
            Add project
          </Button>
        }
      >
        Project roles
      </Heading>
      <Note>A role belongs to one project. It can ask for tools but never grants them.</Note>
      <MembershipRows projects={projects} onEdit={onEdit} />
      {error ? <Note alert>{error}</Note> : null}
      {projects.skills.length ? <Heading>Skills by project</Heading> : null}
      {projects.skills.map(({ membership: m, items, failed }) => {
        const here = items?.filter((i) => i.on || i.note) ?? [];
        const on = here.filter((i) => i.on).length;
        return (
          <details key={m.projectId} className="nx-pf-fold" data-testid={`nexus-profile-skills-${m.projectId}`}>
            <summary>
              {membershipLabel(m)} · {projects.roleLabel(m)} ·{" "}
              {items ? `${on} ${on === 1 ? "skill" : "skills"}` : failed ? "skills unavailable" : "reading…"}
            </summary>
            {failed ? <Note>This project’s skills could not be read.</Note> : null}
            {items && !here.length ? <Note>This project assigns no skills.</Note> : null}
            {here.map((item) => {
              const needs = cards?.find((c) => c.skill.name === item.name)?.needs ?? [];
              return (
                <Row
                  key={item.name}
                  title={toolTitle(item.name)}
                  detail={
                    <>
                      {projectSkillDetail(item) ?? `Only ${member.name}`}
                      {needs.map((n) => {
                        const state = NEED_STATE[n.state];
                        return (
                          <button key={n.id} type="button" className="nx-pf-need" onClick={() => onOpen(n.card?.id ?? n.id)}>
                            {n.card?.name ?? n.target} <Verdict tone={state.tone}>{state.label}</Verdict>
                          </button>
                        );
                      })}
                    </>
                  }
                  end={
                    item.source === "base" ? (
                      <small>Required</small>
                    ) : (
                      <Switch
                        checked={item.on}
                        label={`${toolTitle(item.name)} in ${membershipLabel(m)}`}
                        disabled={!projects.canWrite || projects.busy}
                        onChange={(next) => {
                          setError(null);
                          projects.setSkill(m, item.name, next).catch((cause: unknown) =>
                            setError(humanErrorMessage(cause, "The skill was not changed. Try again.")));
                        }}
                      />
                    )
                  }
                />
              );
            })}
          </details>
        );
      })}
      <Note>Skill changes apply when {member.name} next starts.</Note>
    </div>
  );
}
