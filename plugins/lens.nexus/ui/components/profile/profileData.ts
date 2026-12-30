// Reads and writes behind the agent profile's Projects and Skills tabs. Every
// request carries the agent it was made for; a late answer for another agent
// or another Gateway is dropped.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  clearProjectMemberRoleEntry,
  hydrateProjectRoles,
  readProjectRoles,
  setProjectMemberRole,
  subscribeProjectRoles,
  switchAgentRole,
  useRoleAgentDriver,
  type RoleAgentConfigReadResult,
} from "@/stores/roles";
import { resolveProjectJobRole } from "@/stores/workbench/appChrome/jobRolesSettings";
import { useProjectsListReader } from "@/stores/extensions/extensionRuntime";
import type { NexusSnapshot } from "../../store";
import { harnessKind, isRemoteMember, type NexusMember } from "../../model";
import type { AgentGrants } from "../agentShared";
import { memberProject } from "../NexusDirectory";
import type { AgentToolRequirementsResponse } from "../../mcpGrantsApi";
import { memberships, type Membership, type ProjectName, type ProjectSkills } from "./profileModel";
import { projectSkill, projectSkills, projectSkillWrite } from "./skillScopes";

export type AgentProjects = Readonly<{
  /** Undefined while the membership record is being read, null when it is unavailable. */
  rows: readonly Membership[] | null | undefined;
  skills: readonly ProjectSkills[];
  /** Every project on this machine, for Add project. */
  all: readonly ProjectName[];
  canWrite: boolean;
  busy: boolean;
  roleLabel: (membership: Membership) => string;
  setRole: (membership: Membership, roleId: string | null) => Promise<string | null>;
  add: (projectId: string, roleId: string | null) => Promise<void>;
  remove: (membership: Membership) => Promise<void>;
  /** Assign or unassign one skill for this member in this project only. */
  setSkill: (membership: Membership, name: string, next: boolean) => Promise<void>;
}>;

type ProjectRead = Readonly<{ config: RoleAgentConfigReadResult; requirements: AgentToolRequirementsResponse | null }>;
type Reads = Readonly<Record<string, ProjectRead | "failed">>;
const NO_READS: Reads = {};
const NO_PROJECTS: readonly ProjectName[] = [];

export function useAgentProjects(
  snapshot: NexusSnapshot,
  member: NexusMember,
  grants: AgentGrants,
  cwd: string | null,
  onChanged: () => void,
): AgentProjects {
  const driver = useRoleAgentDriver();
  const list = useProjectsListReader();
  const agentId = member.agentId ?? "";
  const harness = harnessKind(member.agent);
  const gatewayUrl = snapshot.status?.gatewayUrl ?? "";
  const [all, setAll] = useState<readonly ProjectName[]>(NO_PROJECTS);
  const [reads, setReads] = useState<Reads>(NO_READS);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!list) return;
    let live = true;
    void Promise.resolve(list()).then(
      (result) => live && setAll(result.projects.map((p) => ({ id: p.id, name: p.name }))),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [list]);

  const project = memberProject(member);
  const rows = useMemo(
    () => (grants.config?.projectMembers
      ? memberships(grants.config, agentId, all, project)
      : grants.library || grants.config ? null : undefined),
    [grants.config, grants.library, agentId, all, project],
  );
  const ids = (rows ?? []).map((r) => r.projectId).join("\n");
  const rolesVersion = useSyncExternalStore(
    subscribeProjectRoles,
    () => rolesStamp(ids),
    () => "",
  );

  useEffect(() => {
    const projectIds = ids.split("\n").filter(Boolean);
    if (!driver?.readAgentConfig || !agentId || !projectIds.length) {
      setReads(NO_READS);
      return;
    }
    let live = true;
    for (const id of projectIds) {
      void hydrateProjectRoles(id).catch(() => undefined);
      const args = { harness, agentId, ...(gatewayUrl ? { expectedGatewayUrl: gatewayUrl } : {}) };
      void Promise.all([
        driver.readAgentConfig({ ...args, project: id }),
        // Advice only: without it the skill files' own targets still show.
        driver.readAgentToolRequirements?.({ ...args, projectId: id, cwd }).catch(() => null) ?? null,
      ]).then(
        ([config, requirements]) => live && setReads((cur) => ({
          ...cur,
          [id]: { config, requirements: Array.isArray(requirements?.requirements) ? requirements : null },
        })),
        () => live && setReads((cur) => ({ ...cur, [id]: "failed" })),
      );
    }
    return () => {
      live = false;
    };
  }, [driver, agentId, harness, gatewayUrl, ids, cwd, grants.config]);

  const skills = useMemo(
    () =>
      (rows ?? []).map((membership): ProjectSkills => {
        const read = reads[membership.projectId];
        const ctx = read && read !== "failed" ? { config: read.config, agentId, projectId: membership.projectId, roleId: membership.roleId } : null;
        return {
          membership,
          failed: read === "failed",
          items: ctx ? projectSkills(ctx) : null,
          find: (name) => (ctx ? projectSkill(ctx, name) : null),
          requirements: read && read !== "failed" ? read.requirements : null,
        };
      }),
    // rolesVersion stands for the role store's state, which readProjectRoles reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, reads, agentId, rolesVersion],
  );

  const roleLabel = useCallback(
    (m: Membership) => resolveProjectJobRole(m.projectId, m.roleId, { includeRetired: true })?.label ?? "No role",
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rolesVersion],
  );

  const work = async <T,>(task: () => Promise<T>): Promise<T> => {
    setBusy(true);
    try {
      return await task();
    } finally {
      if (mounted.current) {
        setBusy(false);
        grants.reload();
      }
    }
  };
  const side = (projectId: string, roleId: string | null) => {
    const role = resolveProjectJobRole(projectId, roleId, { includeRetired: true });
    return role ? { id: role.id, label: role.label } : null;
  };
  const connected = Boolean(gatewayUrl) && !snapshot.gatewayOffline;
  return {
    rows,
    skills,
    all,
    roleLabel,
    busy,
    canWrite: connected && Boolean(agentId && driver?.setProjectMember) && !isRemoteMember(member),
    setRole: (m, roleId) =>
      work(async () => {
        if (!driver) throw new Error("Project roles are not available here.");
        const result = await switchAgentRole({
          projectId: m.projectId,
          agent: { agentId, name: member.name, gatewayUrl },
          fromRaw: m.roleId,
          fromMemberPresent: true,
          from: side(m.projectId, m.roleId),
          to: side(m.projectId, roleId),
          by: snapshot.status?.localOperatorName?.trim() || "you",
          driver,
        });
        onChanged();
        return result.warning;
      }),
    add: (projectId, roleId) =>
      work(async () => {
        if (!driver?.setProjectMember) throw new Error("Project membership is not available here.");
        await driver.setProjectMember({ projectId, agentId, roleId, expectedMemberPresent: false });
        setProjectMemberRole(projectId, agentId, roleId);
        onChanged();
      }),
    remove: (m) =>
      work(async () => {
        if (!driver?.setProjectMember) throw new Error("Project membership is not available here.");
        await driver.setProjectMember({
          projectId: m.projectId,
          agentId,
          remove: true,
          expectedMemberPresent: true,
          expectedRoleId: m.roleId,
        });
        clearProjectMemberRoleEntry(m.projectId, agentId);
        onChanged();
      }),
    setSkill: (m, name, next) =>
      work(async () => {
        const read = reads[m.projectId];
        if (!driver?.setAgentConfigScope || !read || read === "failed") throw new Error("Skill assignments are not available here.");
        await driver.setAgentConfigScope({
          scope: `project:${m.projectId}/agent:${agentId}`,
          skills: { [name]: projectSkillWrite({ config: read.config, agentId, projectId: m.projectId, roleId: m.roleId }, name, next) },
        });
        onChanged();
      }),
  };
}

let stampSeq = 0;
const stamps = new WeakMap<object, number>();
/** A cheap version string for the role states of these projects: a new number per new state object. */
function rolesStamp(ids: string): string {
  return ids
    .split("\n")
    .filter(Boolean)
    .map((id) => {
      const state = readProjectRoles(id);
      let stamp = stamps.get(state);
      if (stamp === undefined) stamps.set(state, (stamp = ++stampSeq));
      return stamp;
    })
    .join(",");
}
