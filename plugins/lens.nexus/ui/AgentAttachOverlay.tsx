/**
 * Obsidian Deco Attach sub-pages for choosing an agent's Skills, Tools, and
 * Projects in full-pane clarity:
 * - Skills & Tools: 3-column layout (groups, sticky-headed item list, detail
 *   pane with moving `LineFigure` hex rosette when nothing is chosen) + top
 *   proportional tick bar.
 * - Projects: 2-column layout (workspace projects list, role grid + project
 *   skills + default project switch + remove confirmation).
 *
 * Strictly presentational: reads all facts UP from shared per-kind stores via
 * `useAgentAttach`, invokes mutations via `agentAttachCommands`, and styles
 * exclusively through `--lens-attach-*` tokens.
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  FolderKanban,
  Network,
  Plus,
  Search,
  X,
} from "lucide-react";
import { humanRoleName } from "@/lib/humanLabels";
import { useProjectsListReader } from "@/stores/extensions/extensionRuntime";
import { useRoleAgentDriver } from "@/stores/roles";
import {
  resolveJobRole,
  useJobRoles,
} from "@/stores/workbench/appChrome/jobRolesSettings";
import { LineFigure, type LineSheet } from "@/ui/design/primitives";
import { ProviderIcon } from "./AgentBriefParts";
import {
  bulkToggleSkillsCommand,
  openInPluginsCatalogCommand,
  setDefaultProjectCommand,
  setProjectRoleCommand,
  toggleAgentWideSkillCommand,
  toggleProjectMembershipCommand,
  toggleProjectSkillCommand,
  toggleToolGrantCommand,
} from "./agentAttachCommands";
import {
  type AgentAttachFilter,
  type AgentAttachKind,
  type AttachGroupFact,
  type AttachProjectItemFact,
  type AttachSkillItemFact,
  type AttachToolItemFact,
} from "./agentAttachModel";
import { openMcpAccessFromAgentPage } from "./agentPageCommands";
import { toolTitle } from "./components/profile/profileModel";
import { Identicon, identiconMark } from "./identicon";
import { memberShortName, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";
import { avatarForMember } from "./store";
import { useAgentAttach } from "./useAgentAttach";
import "./agentAttachOverlay.css";

const KIND_TITLES: Readonly<Record<AgentAttachKind, string>> = {
  skills: "Skills",
  tools: "Tools",
  projects: "Projects",
};

const KIND_PLACEHOLDERS: Readonly<Record<AgentAttachKind, string>> = {
  skills: "Find a skill",
  tools: "Find a tool",
  projects: "Find a project",
};

const CAPABILITY_NOTES: Readonly<Record<"changes" | "reads" | "deletes", string>> = {
  deletes: "It can take things away for good. Better leave it off, or let the agent ask first.",
  reads: "It changes nothing.",
  changes: "It can make new things and change what is there.",
};

const CAPABILITY_TITLES: Readonly<Record<"changes" | "reads" | "deletes", string>> = {
  deletes: "Deletes",
  reads: "Only looks",
  changes: "Makes and changes",
};

function resolveProbeColor(el: HTMLElement | null): string {
  if (!el || typeof window === "undefined") return "currentColor";
  return window.getComputedStyle(el).color || "currentColor";
}

const EmptyRosette = memo(function EmptyRosette({
  probeRef,
}: {
  probeRef: React.RefObject<HTMLSpanElement | null>;
}) {
  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t }: LineSheet) => {
      const stroke = resolveProbeColor(probeRef.current);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 0.85;
      for (let layer = 0; layer < 24; layer += 1) {
        const v = layer / 23;
        ctx.beginPath();
        for (let i = 0; i <= 6; i += 1) {
          const angle = (i / 6) * Math.PI * 2 + v * 0.7 + t * 0.03;
          const r = Math.min(w, h) * 0.46 * (1 - v * 0.5);
          const x = w / 2 + Math.cos(angle) * r;
          const y = h / 2 + Math.sin(angle) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.globalAlpha = 0.06 + 0.22 * v;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    [probeRef],
  );

  return <LineFigure className="nx-att-rosette" draw={draw} />;
});

const AttachTickStrip = memo(function AttachTickStrip({
  groups,
  onPickGroup,
}: {
  groups: readonly Pick<AttachGroupFact<unknown>, "id" | "title" | "totalCount" | "ticks">[];
  onPickGroup: (groupId: string) => void;
}) {
  return (
    <div className="nx-att-ticks" aria-hidden="true">
      {groups.map((group) => (
        <button
          key={group.id}
          type="button"
          tabIndex={-1}
          className="nx-att-tick-group"
          title={group.title}
          style={{ flexShrink: Math.max(1, group.totalCount) }}
          onClick={() => onPickGroup(group.id)}
        >
          {group.ticks.map((on, idx) => (
            <span
              key={idx}
              className={`nx-att-tick${on ? " is-on" : ""}`}
            />
          ))}
        </button>
      ))}
    </div>
  );
});

export function AgentAttachOverlay({
  ui,
  member,
  kind,
  initialGroupId,
  initialItemId,
  onSwitchKind,
  onClose,
}: {
  ui: NexusUi;
  member: NexusMember;
  kind: AgentAttachKind;
  initialGroupId?: string | null;
  initialItemId?: string | null;
  onSwitchKind: (
    nextKind: AgentAttachKind,
    opts?: { groupId?: string | null; itemId?: string | null },
  ) => void;
  onClose: () => void;
}) {
  const vm = useAgentAttach(ui, member, {
    kind,
    initialGroupId,
    initialItemId,
  });
  const driver = useRoleAgentDriver();
  const listProjects = useProjectsListReader();
  const jobRoles = useJobRoles();
  const displayName = memberShortName(member);
  const avatar = avatarForMember(member, ui.store.getSnapshot().avatars);
  const toneColor = identiconMark(avatar.seed).color;

  const rosetteProbeRef = useRef<HTMLSpanElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const midScrollRef = useRef<HTMLDivElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  const [optimisticItems, setOptimisticItems] = useState<Readonly<Record<string, boolean>>>({});
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [actionFeedback, setActionFeedback] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);
  const [confirmRemoveProject, setConfirmRemoveProject] = useState<string | null>(null);

  // Focus search on mount without jumping scroll
  useEffect(() => {
    searchInputRef.current?.focus({ preventScroll: true });
  }, [kind]);

  // Keep a valid selected project on the Projects page
  useEffect(() => {
    if (kind !== "projects") return;
    if (
      vm.selectedGroupId &&
      vm.projects.some((p) => p.projectId === vm.selectedGroupId)
    ) {
      return;
    }
    const first =
      vm.projects.find((p) => p.current) ??
      vm.projects.find((p) => p.isMember) ??
      vm.projects[0];
    if (first) {
      vm.setSelectedGroupId(first.projectId);
    }
  }, [kind, vm.projects, vm.selectedGroupId, vm]);

  // Escape clears search first, then closes the Attach page
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (confirmRemoveProject) {
        setConfirmRemoveProject(null);
        return;
      }
      if (vm.query) {
        vm.setQuery("");
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmRemoveProject, vm, onClose]);

  const setKeyBusy = (key: string, active: boolean) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (active) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleToggleSkill = async (item: AttachSkillItemFact, nextOn: boolean) => {
    if (!member.agentId || vm.readOnly || item.locked) return;
    const busyKey = `skill:${item.name}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setOptimisticItems((prev) => ({ ...prev, [item.id]: nextOn }));
    setActionFeedback(null);
    try {
      await toggleAgentWideSkillCommand(ui, driver, {
        agentId: member.agentId,
        skillName: item.name,
        enabled: nextOn,
        sessionId: member.sessionId ?? null,
        startedAt: vm.sessionStartedAt,
      });
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : `Could not update ${item.name}.`,
      });
    } finally {
      setOptimisticItems((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setKeyBusy(busyKey, false);
    }
  };

  const handleToggleTool = async (item: AttachToolItemFact, nextAllow: boolean) => {
    if (!member.agentId || vm.hubReadOnly || item.locked) return;
    const busyKey = `tool:${item.wireName}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setOptimisticItems((prev) => ({ ...prev, [item.id]: nextAllow }));
    setActionFeedback(null);
    try {
      await toggleToolGrantCommand(ui, driver, {
        agentId: member.agentId,
        wireName: item.wireName,
        allow: nextAllow,
      });
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : `Could not update ${item.name}.`,
      });
    } finally {
      setOptimisticItems((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setKeyBusy(busyKey, false);
    }
  };

  const handleBulkSkills = async (
    groupId: string,
    items: readonly AttachSkillItemFact[],
    enable: boolean,
  ) => {
    if (!member.agentId || vm.readOnly) return;
    const targets = items.filter((item) => !item.locked && item.on !== enable);
    if (targets.length === 0) return;
    const busyKey = `bulk:${groupId}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setActionFeedback(null);
    try {
      await bulkToggleSkillsCommand(ui, driver, {
        agentId: member.agentId,
        skillNames: targets.map((t) => t.name),
        enabled: enable,
        sessionId: member.sessionId ?? null,
        startedAt: vm.sessionStartedAt,
      });
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Could not update all skills in this pack.",
      });
    } finally {
      setKeyBusy(busyKey, false);
    }
  };

  const handleBulkTools = async (
    groupId: string,
    items: readonly AttachToolItemFact[],
    enable: boolean,
  ) => {
    if (!member.agentId || vm.hubReadOnly) return;
    const targets = items.filter((item) => !item.locked && item.on !== enable);
    if (targets.length === 0) return;
    const busyKey = `bulk:${groupId}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setActionFeedback(null);
    const failed: string[] = [];
    try {
      for (const item of targets) {
        try {
          await toggleToolGrantCommand(ui, driver, {
            agentId: member.agentId,
            wireName: item.wireName,
            allow: enable,
          });
        } catch {
          failed.push(item.name);
        }
      }
      if (failed.length > 0) {
        setActionFeedback({
          tone: "error",
          text: `Could not update ${failed.slice(0, 3).join(", ")}${failed.length > 3 ? ` and ${failed.length - 3} more` : ""}.`,
        });
      }
    } finally {
      setKeyBusy(busyKey, false);
    }
  };

  const handleToggleProjectSkill = async (
    project: AttachProjectItemFact,
    skillName: string,
    nextOn: boolean,
  ) => {
    if (!member.agentId || vm.readOnly) return;
    const busyKey = `pjskill:${project.projectId}:${skillName}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setOptimisticItems((prev) => ({ ...prev, [busyKey]: nextOn }));
    setActionFeedback(null);
    try {
      await toggleProjectSkillCommand(ui, driver, listProjects, {
        agentId: member.agentId,
        projectId: project.projectId,
        roleId: project.roleId,
        skillName,
        enabled: nextOn,
      });
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : `Could not change ${skillName} in ${project.name}.`,
      });
    } finally {
      setOptimisticItems((prev) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
      setKeyBusy(busyKey, false);
    }
  };

  const handleSetRole = async (
    project: AttachProjectItemFact,
    roleId: string | null,
  ) => {
    if (!member.agentId || vm.readOnly) return;
    const busyKey = `role:${project.projectId}:${roleId ?? "none"}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setActionFeedback(null);
    try {
      if (!project.isMember) {
        await toggleProjectMembershipCommand(ui, driver, listProjects, {
          mode: "add",
          agentId: member.agentId,
          projectId: project.projectId,
          roleId,
        });
        setActionFeedback({
          tone: "info",
          text: `${displayName} belongs to ${project.name} now.`,
        });
      } else {
        if (!vm.gatewayUrl) {
          throw new Error("Nexus is not connected right now.");
        }
        const operatorName =
          ui.store.getSnapshot().status?.localOperatorName ?? "you";
        const warning = await setProjectRoleCommand(ui, driver, listProjects, {
          agentId: member.agentId,
          agentName: member.name,
          gatewayUrl: vm.gatewayUrl,
          projectId: project.projectId,
          fromRoleId: project.roleId,
          toRoleId: roleId,
          operatorName,
        });
        if (warning) {
          setActionFeedback({ tone: "info", text: warning });
        }
      }
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Could not update role.",
      });
    } finally {
      setKeyBusy(busyKey, false);
    }
  };

  const handleSetDefaultProject = async (project: AttachProjectItemFact) => {
    if (!member.agentId || vm.readOnly) return;
    const busyKey = `default:${project.projectId}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setActionFeedback(null);
    try {
      await setDefaultProjectCommand(ui, driver, listProjects, {
        agentId: member.agentId,
        projectId: project.projectId,
        roleId: project.roleId,
      });
      setActionFeedback({
        tone: "info",
        text: `Next chat starts in ${project.name}.`,
      });
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : "Could not switch default project.",
      });
    } finally {
      setKeyBusy(busyKey, false);
    }
  };

  const handleRemoveProject = async (project: AttachProjectItemFact) => {
    if (!member.agentId || vm.readOnly) return;
    const busyKey = `remove:${project.projectId}`;
    if (busyKeys.has(busyKey)) return;
    setKeyBusy(busyKey, true);
    setConfirmRemoveProject(null);
    setActionFeedback(null);
    try {
      await toggleProjectMembershipCommand(ui, driver, listProjects, {
        mode: "remove",
        agentId: member.agentId,
        projectId: project.projectId,
        expectedRoleId: project.roleId,
      });
      setActionFeedback({
        tone: "info",
        text: `${displayName} left ${project.name}.`,
      });
    } catch (err) {
      setActionFeedback({
        tone: "error",
        text:
          err instanceof Error
            ? err.message
            : `Could not take ${displayName} out of ${project.name}.`,
      });
    } finally {
      setKeyBusy(busyKey, false);
    }
  };

  const selectedSkill = useMemo<AttachSkillItemFact | null>(() => {
    if (kind !== "skills" || !vm.selectedItemId) return null;
    for (const g of vm.skills.groups) {
      const hit = g.items.find((i) => i.id === vm.selectedItemId || i.name === vm.selectedItemId);
      if (hit) return hit;
    }
    return null;
  }, [kind, vm.selectedItemId, vm.skills.groups]);

  const selectedTool = useMemo<AttachToolItemFact | null>(() => {
    if (kind !== "tools" || !vm.selectedItemId) return null;
    for (const g of vm.tools.groups) {
      const hit = g.items.find(
        (i) =>
          i.id === vm.selectedItemId ||
          i.wireName === vm.selectedItemId ||
          i.rawName === vm.selectedItemId ||
          i.name === vm.selectedItemId,
      );
      if (hit) return hit;
    }
    return null;
  }, [kind, vm.selectedItemId, vm.tools.groups]);

  const selectedProject = useMemo<AttachProjectItemFact | null>(() => {
    if (kind !== "projects") return null;
    return (
      vm.projects.find((p) => p.projectId === vm.selectedGroupId) ??
      vm.projects[0] ??
      null
    );
  }, [kind, vm.projects, vm.selectedGroupId]);

  const memberProjects = useMemo(
    () => vm.projects.filter((p) => p.isMember),
    [vm.projects],
  );

  const isLoading =
    kind === "projects"
      ? (vm.projectsStatus === "loading" || vm.projectsStatus === "idle") &&
        vm.projects.length === 0
      : (vm.grantsStatus === "loading" || vm.grantsStatus === "idle") &&
        (kind === "skills" ? vm.skills.totalCount === 0 : vm.tools.totalCount === 0);

  const isFailed =
    kind === "projects"
      ? vm.projectsStatus === "unavailable" && vm.projects.length === 0
      : vm.grantsStatus === "unavailable" &&
        (kind === "skills" ? vm.skills.totalCount === 0 : vm.tools.totalCount === 0);

  const headerSubtitle =
    kind === "projects" ? (
      <>
        {displayName} is in <b>{memberProjects.length}</b> of {vm.projects.length}
      </>
    ) : kind === "skills" ? (
      <>
        <b>{vm.skills.onCount}</b> of {vm.skills.totalCount} on {displayName}
      </>
    ) : (
      <>
        <b>{vm.tools.onCount}</b> of {vm.tools.totalCount} on {displayName}
      </>
    );

  const tickGroups =
    kind === "skills"
      ? vm.skills.groups
      : kind === "tools"
        ? vm.tools.groups
        : null;

  const isSkillEnabledInProject = (projectId: string, skillName: string): boolean => {
    const busyKey = `pjskill:${projectId}:${skillName}`;
    if (busyKey in optimisticItems) return Boolean(optimisticItems[busyKey]);
    const read = vm.projectReads[projectId];
    if (!read || read === "failed" || !member.agentId) return false;
    const scope = read.config.scopes?.[`project:${projectId}/agent:${member.agentId}`];
    return scope?.skills?.[skillName]?.enabled === true;
  };

  const renderProjectDetail = (project: AttachProjectItemFact) => {
    const projectRead = vm.projectReads[project.projectId];
    const projectSkillsMap =
      projectRead && projectRead !== "failed" && member.agentId
        ? projectRead.config.scopes?.[
            `project:${project.projectId}/agent:${member.agentId}`
          ]?.skills
        : undefined;
    const projectExtraSkills: string[] = projectSkillsMap
      ? Object.entries(projectSkillsMap)
          .filter(([, entry]) => entry?.enabled === true)
          .map(([skillName]) => skillName)
      : [];
    const roleBusyPrefix = `role:${project.projectId}:`;
    const anyRoleBusy = [...busyKeys].some((k) => k.startsWith(roleBusyPrefix));

    return (
      <div className="nx-att-proj nx-att-detail-in" data-testid={`attach-project-${project.projectId}`}>
        <h2>{project.name}</h2>
        <p className="nx-att-sub">
          {project.isMember
            ? project.current
              ? `${displayName} works here now.`
              : `${displayName} belongs to this project.`
            : `${displayName} does not belong to it yet.`}
        </p>

        {actionFeedback ? (
          <p
            className="nx-att-feedback"
            data-tone={actionFeedback.tone}
            role={actionFeedback.tone === "error" ? "alert" : "status"}
          >
            {actionFeedback.text}
          </p>
        ) : null}

        {project.isMember ? (
          <>
            <section className="nx-att-proj-sec">
              <h3>Its role here</h3>
              <div className="nx-att-roles">
                {jobRoles.map((role) => {
                  const active = project.roleId === role.id;
                  const thisBusy = busyKeys.has(`role:${project.projectId}:${role.id}`);
                  return (
                    <button
                      key={role.id}
                      type="button"
                      className="nx-att-role-card"
                      aria-pressed={active}
                      disabled={vm.readOnly || anyRoleBusy}
                      aria-busy={thisBusy ? "true" : undefined}
                      onClick={() => void handleSetRole(project, role.id)}
                    >
                      <b>{thisBusy ? "Saving…" : role.label}</b>
                      <span>Project job role</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="nx-att-role-card"
                  onClick={() =>
                    ui.ctx.nav.openSurface(
                      "settings",
                      { section: "job-roles" },
                      { title: "Settings" },
                    )
                  }
                >
                  <b>
                    <Plus size={12} aria-hidden="true" />
                    Another role
                  </b>
                  <span>Write what it should do</span>
                </button>
              </div>
            </section>

            <section className="nx-att-proj-sec">
              <h3>More skills only here</h3>
              {projectExtraSkills.length > 0 ? (
                projectExtraSkills.map((skillName) => {
                  const busy = busyKeys.has(`pjskill:${project.projectId}:${skillName}`);
                  return (
                    <div key={skillName} className="nx-att-line">
                      <span className="nx-att-line-copy">
                        <span className="nx-att-line-title">{skillName}</span>
                      </span>
                      <button
                        type="button"
                        className="nx-att-btn nx-att-btn-quiet"
                        aria-label={`Take ${skillName} off`}
                        title="Take off"
                        disabled={vm.readOnly || busy}
                        onClick={() => void handleToggleProjectSkill(project, skillName, false)}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              ) : (
                <p className="nx-att-sub">None.</p>
              )}
              <div className="nx-att-actions">
                <button
                  type="button"
                  className="nx-att-btn"
                  onClick={() => onSwitchKind("skills")}
                >
                  <Plus size={14} aria-hidden="true" />
                  Choose skills
                </button>
              </div>
            </section>

            <section className="nx-att-proj-sec">
              <h3>Here</h3>
              <div className="nx-att-line">
                <span className="nx-att-line-copy">
                  <span className="nx-att-line-title">
                    {project.current ? "Works here now" : "Work here next"}
                  </span>
                  <span className="nx-att-line-sub">
                    {project.current
                      ? "Its present chat belongs to this project"
                      : "Its next chat starts in this project"}
                  </span>
                </span>
                {!project.current ? (
                  <button
                    type="button"
                    className="nx-att-btn"
                    disabled={vm.readOnly || busyKeys.has(`default:${project.projectId}`)}
                    aria-busy={busyKeys.has(`default:${project.projectId}`) ? "true" : undefined}
                    onClick={() => void handleSetDefaultProject(project)}
                  >
                    {busyKeys.has(`default:${project.projectId}`) ? "Switching…" : "Switch"}
                  </button>
                ) : null}
              </div>

              {confirmRemoveProject === project.projectId ? (
                <div className="nx-att-notice" role="alert">
                  <p>
                    {displayName} loses its role and the skills of {project.name}.
                  </p>
                  <button
                    type="button"
                    className="nx-att-btn nx-att-btn-key"
                    disabled={busyKeys.has(`remove:${project.projectId}`)}
                    onClick={() => void handleRemoveProject(project)}
                  >
                    {busyKeys.has(`remove:${project.projectId}`)
                      ? "Removing…"
                      : `Take it out of ${project.name}`}
                  </button>
                  <button
                    type="button"
                    className="nx-att-btn"
                    onClick={() => setConfirmRemoveProject(null)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="nx-att-actions">
                  <button
                    type="button"
                    className="nx-att-btn nx-att-btn-danger"
                    disabled={vm.readOnly || busyKeys.has(`remove:${project.projectId}`)}
                    onClick={() => setConfirmRemoveProject(project.projectId)}
                  >
                    Take {displayName} out
                  </button>
                </div>
              )}
            </section>
          </>
        ) : (
          <>
            <p className="nx-att-desc">
              {displayName} does not belong to it. As what should it join?
            </p>
            <div className="nx-att-roles">
              {jobRoles.map((role) => {
                const thisBusy = busyKeys.has(`role:${project.projectId}:${role.id}`);
                return (
                  <button
                    key={role.id}
                    type="button"
                    className="nx-att-role-card"
                    disabled={vm.readOnly || anyRoleBusy}
                    aria-busy={thisBusy ? "true" : undefined}
                    onClick={() => void handleSetRole(project, role.id)}
                  >
                    <b>{thisBusy ? "Joining…" : role.label}</b>
                    <span>Project job role</span>
                  </button>
                );
              })}
              <button
                type="button"
                className="nx-att-role-card"
                disabled={vm.readOnly || anyRoleBusy}
                aria-busy={busyKeys.has(`role:${project.projectId}:none`) ? "true" : undefined}
                onClick={() => void handleSetRole(project, null)}
              >
                <b>
                  {busyKeys.has(`role:${project.projectId}:none`)
                    ? "Joining…"
                    : "Without a role"}
                </b>
                <span>Decide later</span>
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const renderSkillDetail = (item: AttachSkillItemFact) => {
    const isOn =
      item.id in optimisticItems ? Boolean(optimisticItems[item.id]) : item.on;
    const isBusy = busyKeys.has(`skill:${item.name}`);

    return (
      <div className="nx-att-detail-in" data-testid={`attach-detail-${item.id}`}>
        <button
          type="button"
          className="nx-att-btn nx-att-btn-quiet nx-att-detail-back"
          onClick={() => vm.setSelectedItemId(null)}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          Back
        </button>
        <h2>{item.name}</h2>
        <p className="nx-att-sub">{item.groupTitle}</p>
        {item.description ? <p className="nx-att-desc">{item.description}</p> : null}

        <div className="nx-att-actions">
          <button
            type="button"
            className="nx-att-btn"
            onClick={() => openInPluginsCatalogCommand("skills", item.name)}
          >
            <BookOpen size={14} aria-hidden="true" />
            View in Skills
          </button>
        </div>

        {item.locked ? (
          <p className="nx-att-sub">Every agent has it.</p>
        ) : (
          <>
            <label
              className={`nx-att-big-toggle${isOn ? " is-on" : ""}${vm.readOnly ? " is-dim" : ""}`}
            >
              <span className="nx-att-line-copy">
                <span className="nx-att-line-title">Everywhere</span>
                <span className="nx-att-line-sub">
                  {isBusy ? "Saving…" : `${displayName} knows it in every chat`}
                </span>
              </span>
              <span className="nx-att-switch" data-busy={isBusy ? "true" : undefined}>
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={`Everywhere for ${item.name}`}
                  checked={isOn}
                  disabled={vm.readOnly || isBusy}
                  onChange={(e) => void handleToggleSkill(item, e.currentTarget.checked)}
                />
                <span className="nx-att-switch-track" />
              </span>
            </label>

            {memberProjects.map((project) => {
              const pjKey = `pjskill:${project.projectId}:${item.name}`;
              const pjBusy = busyKeys.has(pjKey);
              const pjOn = isSkillEnabledInProject(project.projectId, item.name);
              return (
                <label
                  key={project.projectId}
                  className={`nx-att-line${isOn ? " is-dim" : ""}`}
                >
                  <span className="nx-att-line-copy">
                    <span className="nx-att-line-title">Only in {project.name}</span>
                    {pjBusy ? <span className="nx-att-line-sub">Saving…</span> : null}
                  </span>
                  <span className="nx-att-switch" data-busy={pjBusy ? "true" : undefined}>
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={`Only in ${project.name}`}
                      checked={pjOn}
                      disabled={vm.readOnly || isOn || pjBusy}
                      onChange={(e) =>
                        void handleToggleProjectSkill(
                          project,
                          item.name,
                          e.currentTarget.checked,
                        )
                      }
                    />
                    <span className="nx-att-switch-track" />
                  </span>
                </label>
              );
            })}
            <p className="nx-att-sub" style={{ paddingTop: "0.625rem" }}>
              Counts from its next start.
            </p>
          </>
        )}

        {item.requiredTools.length > 0 ? (
          <section className="nx-att-detail-sec">
            <h3>Tools it asks for</h3>
            {item.requiredTools.map((reqName) => {
              const matchedTool = vm.tools.groups
                .flatMap((g) => g.items)
                .find(
                  (t) =>
                    t.wireName === reqName ||
                    t.rawName.toLowerCase() === reqName.toLowerCase() ||
                    t.name.toLowerCase() === reqName.toLowerCase(),
                );
              const allowed = matchedTool?.on ?? false;
              const toolBusy = matchedTool
                ? busyKeys.has(`tool:${matchedTool.wireName}`)
                : false;
              return (
                <div key={reqName} className="nx-att-line">
                  <span className="nx-att-line-copy">
                    <span className="nx-att-line-title">
                      {matchedTool?.name ?? toolTitle(reqName)}
                    </span>
                    {matchedTool ? (
                      <span className="nx-att-line-sub">{matchedTool.serverName}</span>
                    ) : null}
                  </span>
                  {allowed ? (
                    <span className="nx-att-always">allowed</span>
                  ) : matchedTool && !matchedTool.locked ? (
                    <button
                      type="button"
                      className="nx-att-btn"
                      disabled={vm.hubReadOnly || toolBusy}
                      onClick={() => void handleToggleTool(matchedTool, true)}
                    >
                      {toolBusy ? "Allowing…" : "Allow"}
                    </button>
                  ) : (
                    <span className="nx-att-always">not connected</span>
                  )}
                </div>
              );
            })}
          </section>
        ) : null}

        {item.foundSkillId ? (
          <section className="nx-att-detail-sec">
            <h3>What is in it</h3>
            {vm.selectedSkillTextStatus === "loading" ? (
              <div className="nx-att-skel-stack" style={{ paddingInline: 0 }}>
                <span className="nx-att-skel nx-att-skel-block" />
              </div>
            ) : vm.selectedSkillTextStatus === "unavailable" ? (
              <p className="nx-att-sub">Could not read SKILL.md right now.</p>
            ) : vm.selectedSkillText ? (
              <article className="nx-att-reading">{vm.selectedSkillText}</article>
            ) : (
              <p className="nx-att-sub">No SKILL.md text reported.</p>
            )}
          </section>
        ) : null}
      </div>
    );
  };

  const renderToolDetail = (item: AttachToolItemFact) => {
    const isOn =
      item.id in optimisticItems ? Boolean(optimisticItems[item.id]) : item.on;
    const isBusy = busyKeys.has(`tool:${item.wireName}`);

    return (
      <div className="nx-att-detail-in" data-testid={`attach-detail-${item.id}`}>
        <button
          type="button"
          className="nx-att-btn nx-att-btn-quiet nx-att-detail-back"
          onClick={() => vm.setSelectedItemId(null)}
        >
          <ArrowLeft size={14} aria-hidden="true" />
          Back
        </button>
        <h2>{item.name}</h2>
        <p className="nx-att-sub">{item.serverName}</p>
        <p className="nx-att-wire">{item.wireName}</p>
        {item.description ? <p className="nx-att-desc">{item.description}</p> : null}

        {item.blockedBy ? (
          <div className="nx-att-notice" role="status">
            <p>{item.blockedBy}</p>
          </div>
        ) : null}

        <div className="nx-att-actions">
          <button
            type="button"
            className="nx-att-btn"
            onClick={() => openInPluginsCatalogCommand("mcps", item.serverId)}
          >
            <Network size={14} aria-hidden="true" />
            View in MCPs
          </button>
        </div>

        {item.locked ? (
          <p className="nx-att-sub">Every agent has it.</p>
        ) : (
          <label
            className={`nx-att-big-toggle${isOn ? " is-on" : ""}${vm.hubReadOnly ? " is-dim" : ""}`}
          >
            <span className="nx-att-line-copy">
              <span className="nx-att-line-title">{displayName} may use it</span>
              <span className="nx-att-line-sub">
                {isBusy ? "Saving…" : "Counts at once, in every project"}
              </span>
            </span>
            <span className="nx-att-switch" data-busy={isBusy ? "true" : undefined}>
              <input
                type="checkbox"
                role="switch"
                aria-label={`${displayName} may use ${item.name}`}
                checked={isOn}
                disabled={vm.hubReadOnly || isBusy}
                onChange={(e) => void handleToggleTool(item, e.currentTarget.checked)}
              />
              <span className="nx-att-switch-track" />
            </span>
          </label>
        )}

        {item.capability !== null ? (
          <section className="nx-att-detail-sec">
            <h3>What it does</h3>
            <div className="nx-att-line">
              <span className="nx-att-line-copy">
                <span className="nx-att-line-title">
                  {CAPABILITY_TITLES[item.capability]}
                </span>
                <span className="nx-att-line-sub">
                  {CAPABILITY_NOTES[item.capability]}
                </span>
              </span>
            </div>
          </section>
        ) : null}

        {item.skillsAsking.length > 0 ? (
          <section className="nx-att-detail-sec">
            <h3>Skills that ask for it</h3>
            {item.skillsAsking.map((skillName) => {
              const skillMatch = vm.skills.groups
                .flatMap((g) => g.items)
                .find((s) => s.name === skillName);
              return (
                <button
                  key={skillName}
                  type="button"
                  className="nx-att-line"
                  onClick={() =>
                    onSwitchKind("skills", {
                      itemId: skillMatch?.id ?? `skill:${skillName}`,
                    })
                  }
                >
                  <span className="nx-att-line-copy">
                    <span className="nx-att-line-title">{skillName}</span>
                    <span className="nx-att-line-sub">
                      {skillMatch?.on ? `${displayName} has it` : `Not on ${displayName}`}
                    </span>
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              );
            })}
          </section>
        ) : null}

        {member.agentId ? (
          <section className="nx-att-detail-sec">
            <h3>Changes</h3>
            <div className="nx-att-line">
              <span className="nx-att-line-copy">
                <span className="nx-att-line-title">Who changed what</span>
                <span className="nx-att-line-sub">Full grant history for {displayName}</span>
              </span>
              <button
                type="button"
                className="nx-att-btn"
                onClick={() =>
                  openMcpAccessFromAgentPage(
                    ui,
                    member.agentId!,
                    "history",
                    vm.gatewayUrl,
                  )
                }
              >
                Show
              </button>
            </div>
          </section>
        ) : null}
      </div>
    );
  };

  const handlePickTickGroup = useCallback(
    (groupId: string) => {
      vm.setQuery("");
      vm.setSelectedGroupId(groupId);
      vm.setSelectedItemId(null);
      midScrollRef.current?.scrollTo?.({ top: 0 });
    },
    [vm.setQuery, vm.setSelectedGroupId, vm.setSelectedItemId],
  );

  const hasDetailItem = Boolean(
    kind === "skills" ? selectedSkill : kind === "tools" ? selectedTool : false,
  );

  return (
    <section
      className={`nx-att${kind === "projects" ? " is-projects" : ""}${hasDetailItem ? " has-item" : ""}`}
      aria-label={`${KIND_TITLES[kind]} of ${displayName}`}
      data-testid={`agent-attach-${kind}`}
      style={{ ["--att-tone" as string]: toneColor } as CSSProperties}
    >
      <span
        ref={rosetteProbeRef}
        className="nx-att-probe"
        style={{ color: "var(--lens-attach-rosette)" }}
        aria-hidden="true"
      />

      <div className="nx-att-head-wrap">
        <header className="nx-att-head">
          <button
            type="button"
            className="nx-att-back"
            aria-label={`Back to ${displayName}`}
            title={`Back to ${displayName}`}
            onClick={onClose}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <span className="nx-att-face">
            <Identicon name={avatar.seed} />
          </span>
          <h2 className="nx-att-title">
            <span>{KIND_TITLES[kind]}</span>
            <small>{headerSubtitle}</small>
          </h2>
          <label className="nx-att-find">
            <Search size={14} aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder={KIND_PLACEHOLDERS[kind]}
              aria-label={KIND_PLACEHOLDERS[kind]}
              value={vm.query}
              onChange={(e) => vm.setQuery(e.currentTarget.value)}
            />
          </label>
          {kind !== "projects" ? (
            <div className="nx-att-seg" role="group" aria-label="Show">
              {(
                [
                  ["all", "All"],
                  ["on", "On"],
                  ["off", "Off"],
                ] as readonly [AgentAttachFilter, string][]
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={vm.filter === value}
                  onClick={() => vm.setFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </header>

        {tickGroups && tickGroups.length > 0 ? (
          <AttachTickStrip
            groups={tickGroups}
            onPickGroup={handlePickTickGroup}
          />
        ) : null}
      </div>

      {/* Left navigation column */}
      <nav className="nx-att-left" aria-label={`${KIND_TITLES[kind]} groups`}>
        {isLoading ? (
          <div className="nx-att-skel-stack" aria-busy="true" aria-label="Loading groups">
            <span className="nx-att-skel nx-att-skel-row" />
            <span className="nx-att-skel nx-att-skel-row" />
            <span className="nx-att-skel nx-att-skel-row" />
          </div>
        ) : kind === "projects" ? (
          vm.projects.length > 0 ? (
            vm.projects.map((project) => {
              const roleLabel = project.roleId
                ? humanRoleName(resolveJobRole(jobRoles, project.roleId)?.label, project.roleId)
                : project.isMember
                  ? "Member"
                  : "Not a member";
              return (
                <button
                  key={project.projectId}
                  type="button"
                  className="nx-att-group-btn"
                  aria-current={
                    selectedProject?.projectId === project.projectId ? "true" : undefined
                  }
                  onClick={() => {
                    vm.setSelectedGroupId(project.projectId);
                    setConfirmRemoveProject(null);
                    setActionFeedback(null);
                  }}
                >
                  <span className="nx-att-group-icon" aria-hidden="true">
                    <FolderKanban size={15} />
                  </span>
                  <span className="nx-att-group-copy">
                    <span className="nx-att-group-name">{project.name}</span>
                    <span className="nx-att-group-sub">{roleLabel}</span>
                  </span>
                  {project.isMember ? <span className="nx-att-dot" aria-hidden="true" /> : null}
                </button>
              );
            })
          ) : (
            <p className="nx-att-none">
              {isFailed
                ? "Could not load projects right now."
                : vm.query
                  ? `Nothing found for "${vm.query}".`
                  : "No projects yet."}
            </p>
          )
        ) : (
          <>
            <button
              type="button"
              className="nx-att-group-btn"
              aria-current={!vm.query && vm.selectedGroupId === null ? "true" : undefined}
              onClick={() => {
                vm.setQuery("");
                vm.setSelectedGroupId(null);
                vm.setSelectedItemId(null);
                midScrollRef.current?.scrollTo?.({ top: 0 });
              }}
            >
              <span className="nx-att-group-copy">
                <span className="nx-att-group-name">Everything</span>
              </span>
              <em
                className={`nx-att-count${
                  (kind === "skills" ? vm.skills.onCount : vm.tools.onCount) > 0
                    ? " is-on"
                    : ""
                }`}
              >
                {kind === "skills"
                  ? `${vm.skills.onCount} of ${vm.skills.totalCount}`
                  : `${vm.tools.onCount} of ${vm.tools.totalCount}`}
              </em>
            </button>

            {(kind === "skills" ? vm.skills.groups : vm.tools.groups).map((group) => (
              <button
                key={group.id}
                type="button"
                className="nx-att-group-btn"
                aria-current={
                  !vm.query && vm.selectedGroupId === group.id ? "true" : undefined
                }
                onClick={() => {
                  vm.setQuery("");
                  vm.setSelectedGroupId(group.id);
                  vm.setSelectedItemId(null);
                  midScrollRef.current?.scrollTo?.({ top: 0 });
                }}
              >
                {kind === "tools" ? (
                  <span className="nx-att-group-icon" aria-hidden="true">
                    <ProviderIcon id={group.id} />
                  </span>
                ) : null}
                <span className="nx-att-group-copy">
                  <span className="nx-att-group-name">{group.title}</span>
                  {group.warning ? (
                    <span className="nx-att-group-sub is-warn">{group.warning}</span>
                  ) : group.subtitle ? (
                    <span className="nx-att-group-sub">{group.subtitle}</span>
                  ) : null}
                </span>
                <em className={`nx-att-count${group.onCount > 0 ? " is-on" : ""}`}>
                  {group.onCount > 0
                    ? `${group.onCount} of ${group.totalCount}`
                    : String(group.totalCount)}
                </em>
              </button>
            ))}

            <button
              type="button"
              className="nx-att-btn nx-att-btn-quiet nx-att-more-btn"
              onClick={() =>
                openInPluginsCatalogCommand(kind === "skills" ? "skills" : "mcps")
              }
            >
              <Plus size={14} aria-hidden="true" />
              {kind === "skills" ? "Get more packs" : "Connect more"}
            </button>
          </>
        )}
      </nav>

      {/* Middle column (or project detail column for Projects) */}
      <div ref={midScrollRef} className="nx-att-mid">
        {actionFeedback && kind !== "projects" ? (
          <p
            className="nx-att-feedback"
            style={{ padding: "0.75rem 0.75rem 0" }}
            data-tone={actionFeedback.tone}
            role={actionFeedback.tone === "error" ? "alert" : "status"}
          >
            {actionFeedback.text}
          </p>
        ) : null}

        {isLoading ? (
          <div className="nx-att-skel-stack" aria-busy="true" aria-label={`Loading ${KIND_TITLES[kind]}`}>
            <span className="nx-att-skel nx-att-skel-row" />
            <span className="nx-att-skel nx-att-skel-row" />
            <span className="nx-att-skel nx-att-skel-row" />
            <span className="nx-att-skel nx-att-skel-row" />
          </div>
        ) : isFailed ? (
          <p className="nx-att-none" role="status">
            Could not load {KIND_TITLES[kind].toLowerCase()} right now.
          </p>
        ) : kind === "projects" ? (
          selectedProject ? (
            renderProjectDetail(selectedProject)
          ) : (
            <p className="nx-att-none">No project selected.</p>
          )
        ) : kind === "skills" ? (
          vm.skills.visibleGroups.length === 0 ? (
            <p className="nx-att-none">
              {vm.query
                ? `Nothing found for "${vm.query}".`
                : vm.filter === "on"
                  ? "Nothing is switched on here."
                  : "Everything here is switched on."}
            </p>
          ) : (
            vm.skills.visibleGroups.map((group) => {
              const bulkBusy = busyKeys.has(`bulk:${group.id}`);
              return (
                <section key={group.id}>
                  <div className="nx-att-group-head">
                    <div className="nx-att-group-head-copy">
                      <h3>
                        <button
                          type="button"
                          title={`View ${group.title} in Skills`}
                          onClick={() => openInPluginsCatalogCommand("skills", group.title)}
                        >
                          {group.title}
                          <ChevronRight size={13} aria-hidden="true" />
                        </button>
                      </h3>
                      {group.subtitle ? <p>{group.subtitle}</p> : null}
                    </div>
                    {group.bulkActionLabel && group.toggleableCount > 1 ? (
                      <button
                        type="button"
                        className="nx-att-btn"
                        disabled={vm.readOnly || bulkBusy}
                        aria-busy={bulkBusy ? "true" : undefined}
                        onClick={() =>
                          void handleBulkSkills(
                            group.id,
                            group.items,
                            group.bulkActionEnable,
                          )
                        }
                      >
                        {bulkBusy ? "Saving…" : group.bulkActionLabel}
                      </button>
                    ) : null}
                  </div>
                  {group.items.map((item) => {
                    const isOn =
                      item.id in optimisticItems
                        ? Boolean(optimisticItems[item.id])
                        : item.on;
                    const isBusy = busyKeys.has(`skill:${item.name}`);
                    const isCur = selectedSkill?.id === item.id;
                    return (
                      <div
                        key={item.id}
                        className={`nx-att-item${isCur ? " is-cur" : ""}${isOn ? " is-on" : ""}`}
                      >
                        <button
                          type="button"
                          className="nx-att-item-btn"
                          onClick={() => {
                            vm.setSelectedItemId(item.id);
                            detailScrollRef.current?.scrollTo?.({ top: 0 });
                          }}
                        >
                          <span className="nx-att-item-name">{item.name}</span>
                          {item.description ? (
                            <span className="nx-att-item-sub">{item.description}</span>
                          ) : null}
                        </button>
                        {item.locked ? (
                          <span className="nx-att-always">always</span>
                        ) : (
                          <label
                            className="nx-att-switch"
                            title={isOn ? "Take off" : "Give"}
                            data-busy={isBusy ? "true" : undefined}
                          >
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={item.name}
                              checked={isOn}
                              disabled={vm.readOnly || isBusy}
                              onChange={(e) =>
                                void handleToggleSkill(item, e.currentTarget.checked)
                              }
                            />
                            <span className="nx-att-switch-track" />
                          </label>
                        )}
                      </div>
                    );
                  })}
                </section>
              );
            })
          )
        ) : vm.tools.visibleGroups.length === 0 ? (
          <p className="nx-att-none">
            {vm.query
              ? `Nothing found for "${vm.query}".`
              : vm.filter === "on"
                ? "Nothing is switched on here."
                : "Everything here is switched on."}
          </p>
        ) : (
          vm.tools.visibleGroups.map((group) => {
            const bulkBusy = busyKeys.has(`bulk:${group.id}`);
            const sections = group.subgroups
              ? group.subgroups.map((sg) => ({
                  key: sg.bucket,
                  heading: sg.label,
                  items: sg.items,
                }))
              : [{ key: "all", heading: "", items: group.items }];
            return (
              <section key={group.id}>
                <div className="nx-att-group-head">
                  <div className="nx-att-group-head-copy">
                    <h3>
                      <button
                        type="button"
                        title={`View ${group.title} in MCPs`}
                        onClick={() => openInPluginsCatalogCommand("mcps", group.id)}
                      >
                        {group.title}
                        <ChevronRight size={13} aria-hidden="true" />
                      </button>
                    </h3>
                    {group.warning ? (
                      <p className="nx-att-group-sub is-warn">{group.warning}</p>
                    ) : group.subtitle ? (
                      <p>{group.subtitle}</p>
                    ) : null}
                  </div>
                  {group.bulkActionLabel && group.toggleableCount > 1 ? (
                    <button
                      type="button"
                      className="nx-att-btn"
                      disabled={vm.hubReadOnly || bulkBusy}
                      aria-busy={bulkBusy ? "true" : undefined}
                      onClick={() =>
                        void handleBulkTools(
                          group.id,
                          group.items,
                          group.bulkActionEnable,
                        )
                      }
                    >
                      {bulkBusy ? "Saving…" : group.bulkActionLabel}
                    </button>
                  ) : null}
                </div>
                {sections.map((sec) => (
                  <div key={sec.key}>
                    {sec.heading ? <h4 className="nx-att-subhead">{sec.heading}</h4> : null}
                    {sec.items.map((item) => {
                      const isOn =
                        item.id in optimisticItems
                          ? Boolean(optimisticItems[item.id])
                          : item.on;
                      const isBusy = busyKeys.has(`tool:${item.wireName}`);
                      const isCur = selectedTool?.id === item.id;
                      return (
                        <div
                          key={item.id}
                          className={`nx-att-item${isCur ? " is-cur" : ""}${isOn ? " is-on" : ""}`}
                        >
                          <button
                            type="button"
                            className="nx-att-item-btn"
                            onClick={() => {
                              vm.setSelectedItemId(item.id);
                              detailScrollRef.current?.scrollTo?.({ top: 0 });
                            }}
                          >
                            <span className="nx-att-item-name">{item.name}</span>
                            {item.capability === "deletes" ? (
                              <span className="nx-att-item-sub is-warn">
                                Can delete things
                              </span>
                            ) : item.description ? (
                              <span className="nx-att-item-sub">{item.description}</span>
                            ) : null}
                          </button>
                          {item.locked ? (
                            <span className="nx-att-always">always</span>
                          ) : (
                            <label
                              className="nx-att-switch"
                              title={isOn ? "Take off" : "Give"}
                              data-busy={isBusy ? "true" : undefined}
                            >
                              <input
                                type="checkbox"
                                role="switch"
                                aria-label={item.name}
                                checked={isOn}
                                disabled={vm.hubReadOnly || isBusy}
                                onChange={(e) =>
                                  void handleToggleTool(item, e.currentTarget.checked)
                                }
                              />
                              <span className="nx-att-switch-track" />
                            </label>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </section>
            );
          })
        )}
      </div>

      {/* Right detail column (Skills & Tools only) */}
      {kind !== "projects" ? (
        <aside ref={detailScrollRef} className="nx-att-detail">
          {kind === "skills" && selectedSkill ? (
            renderSkillDetail(selectedSkill)
          ) : kind === "tools" && selectedTool ? (
            renderToolDetail(selectedTool)
          ) : (
            <div className="nx-att-empty">
              <EmptyRosette probeRef={rosetteProbeRef} />
              <p>
                Press one to read all about it.
                <br />
                The switch gives it to {displayName}.
              </p>
            </div>
          )}
        </aside>
      ) : null}
    </section>
  );
}
