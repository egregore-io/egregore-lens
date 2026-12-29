/**
 * Pure domain rules and projections for the Obsidian Deco Attach sub-pages
 * (Skills, Tools, Projects) of an agent.
 *
 * Every input and output is plain serializable data with zero functions and
 * zero React dependencies. Tool and server display labels come strictly from
 * `toolTitle` and `serverTitle`, and capability metadata is surfaced ONLY when
 * the tool itself explicitly reports it (never guessed from the tool name).
 */

import { humanProjectName } from "@/lib/humanLabels";
import type { GrantsView, ServerTool } from "./agentProfileModel";
import {
  serverTitle,
  toolTitle,
  type Membership,
  type ProjectName,
} from "./components/profile/profileModel";
import type { McpGrantEffectiveResponse } from "./mcpGrantsApi";
import type { Pack } from "./toolShelf/packShelf";
import type { FoundSkill } from "./toolShelf/skillShelf";

export type AgentAttachKind = "skills" | "tools" | "projects";
export type AgentAttachFilter = "all" | "on" | "off";
export type ToolCapabilityBucket = "changes" | "reads" | "deletes";

export const TOOL_SUBGROUP_THRESHOLD = 12;

export const TOOL_CAPABILITY_LABELS: Readonly<Record<ToolCapabilityBucket, string>> = {
  changes: "Makes and changes",
  reads: "Only looks",
  deletes: "Deletes",
};

type ToolAnnotationsLike = Readonly<{
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}>;

type ToolWithOptionalAnnotations = ServerTool &
  Readonly<{
    annotations?: ToolAnnotationsLike | null;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  }>;

/**
 * Reads explicit capability metadata reported by the tool itself (MCP tool
 * annotations). Returns `null` when the tool does not report capability hints
 * — never guesses from the tool name or description.
 */
export function reportedToolCapability(
  tool: ToolWithOptionalAnnotations,
): ToolCapabilityBucket | null {
  const destructive =
    tool.annotations?.destructiveHint ?? tool.destructiveHint;
  const readOnly = tool.annotations?.readOnlyHint ?? tool.readOnlyHint;
  if (destructive === true) return "deletes";
  if (readOnly === true) return "reads";
  if (readOnly === false && destructive === false) return "changes";
  return null;
}

const AUTH_WARNING_RE = /auth|sign[\s-]?in|login|token|expired|credential/i;

export type AttachSkillItemFact = Readonly<{
  id: string;
  name: string;
  description: string;
  groupId: string;
  groupTitle: string;
  on: boolean;
  locked: boolean;
  requiredTools: readonly string[];
  foundSkillId: string | null;
  moreFiles: boolean;
  searchText: string;
}>;

export type AttachToolItemFact = Readonly<{
  id: string;
  wireName: string;
  rawName: string;
  name: string;
  description: string;
  serverId: string;
  serverName: string;
  on: boolean;
  locked: boolean;
  globalDisabled: boolean;
  blockedBy: string | null;
  capability: ToolCapabilityBucket | null;
  skillsAsking: readonly string[];
  searchText: string;
}>;

export type AttachGroupFact<TItem> = Readonly<{
  id: string;
  title: string;
  subtitle: string;
  warning: string | null;
  totalCount: number;
  onCount: number;
  toggleableCount: number;
  toggleableOnCount: number;
  bulkActionLabel: string | null;
  bulkActionEnable: boolean;
  items: readonly TItem[];
  ticks: readonly boolean[];
}>;

export type AttachSkillPageSummary = Readonly<{
  totalCount: number;
  onCount: number;
  groups: readonly AttachGroupFact<AttachSkillItemFact>[];
  visibleGroups: readonly AttachGroupFact<AttachSkillItemFact>[];
}>;

export type AttachToolSubgroupFact = Readonly<{
  bucket: ToolCapabilityBucket;
  label: string;
  warning: string | null;
  items: readonly AttachToolItemFact[];
}>;

export type AttachToolGroupFact = AttachGroupFact<AttachToolItemFact> &
  Readonly<{
    subgroups: readonly AttachToolSubgroupFact[] | null;
  }>;

export type AttachToolPageSummary = Readonly<{
  totalCount: number;
  onCount: number;
  groups: readonly AttachToolGroupFact[];
  visibleGroups: readonly AttachToolGroupFact[];
}>;

export type AttachProjectItemFact = Readonly<{
  projectId: string;
  name: string;
  isMember: boolean;
  current: boolean;
  roleId: string | null;
}>;

function computeBulkAction(
  toggleableCount: number,
  toggleableOnCount: number,
): { label: string | null; enable: boolean } {
  if (toggleableCount === 0) return { label: null, enable: false };
  if (toggleableOnCount === 0) {
    return { label: `Give all ${toggleableCount}`, enable: true };
  }
  if (toggleableOnCount < toggleableCount) {
    const rest = toggleableCount - toggleableOnCount;
    return { label: `Give the other ${rest}`, enable: true };
  }
  return { label: `Take all ${toggleableCount} off`, enable: false };
}

export function buildAttachSkillsCatalog(input: {
  grants: GrantsView | null;
  packs: readonly Pack[];
  foundSkills: readonly FoundSkill[];
}): Readonly<{
  totalCount: number;
  onCount: number;
  groups: readonly AttachGroupFact<AttachSkillItemFact>[];
}> {
  const { grants, packs, foundSkills } = input;
  if (!grants) {
    return { totalCount: 0, onCount: 0, groups: [] };
  }

  const foundByName = new Map(foundSkills.map((s) => [s.name, s]));
  const packBySkillName = new Map<string, Pack>();
  for (const pack of packs) {
    for (const part of pack.inside?.skills ?? []) {
      if (!packBySkillName.has(part.name)) {
        packBySkillName.set(part.name, pack);
      }
    }
  }

  const groupMeta = new Map<string, { title: string; subtitle: string }>();
  const buckets = new Map<string, AttachSkillItemFact[]>();

  for (const skill of grants.skills) {
    const pack = packBySkillName.get(skill.name);
    const found = foundByName.get(skill.name);
    let groupId: string;
    let groupTitle: string;
    let groupSubtitle: string;

    if (pack) {
      groupId = `pack:${pack.id}`;
      groupTitle = pack.title;
      groupSubtitle = pack.says || pack.source;
    } else if (skill.locked) {
      groupId = "builtin";
      groupTitle = "Built in";
      groupSubtitle = "Required for every agent";
    } else if (skill.source === "project") {
      groupId = "project";
      groupTitle = "Project skills";
      groupSubtitle = "From project folders";
    } else {
      groupId = "own";
      groupTitle = "Your skills";
      groupSubtitle = "Saved on this computer";
    }

    if (!groupMeta.has(groupId)) {
      groupMeta.set(groupId, { title: groupTitle, subtitle: groupSubtitle });
    }
    const item: AttachSkillItemFact = {
      id: `skill:${skill.name}`,
      name: skill.name,
      description: skill.description,
      groupId,
      groupTitle,
      on: skill.on,
      locked: skill.locked,
      requiredTools: [
        ...(skill.tools ?? []),
        ...(skill.needs ?? []),
      ],
      foundSkillId: found?.id ?? null,
      moreFiles: Boolean(found?.moreFiles),
      searchText: `${skill.name} ${skill.description} ${groupTitle}`.toLowerCase(),
    };
    const arr = buckets.get(groupId);
    if (arr) arr.push(item);
    else buckets.set(groupId, [item]);
  }

  const groups: AttachGroupFact<AttachSkillItemFact>[] = [];
  for (const [id, items] of buckets.entries()) {
    const meta = groupMeta.get(id)!;
    const onCount = items.filter((i) => i.on).length;
    const toggleable = items.filter((i) => !i.locked);
    const toggleableOn = toggleable.filter((i) => i.on).length;
    const bulk = computeBulkAction(toggleable.length, toggleableOn);
    groups.push({
      id,
      title: meta.title,
      subtitle: meta.subtitle,
      warning: null,
      totalCount: items.length,
      onCount,
      toggleableCount: toggleable.length,
      toggleableOnCount: toggleableOn,
      bulkActionLabel: bulk.label,
      bulkActionEnable: bulk.enable,
      items,
      ticks: items.map((i) => i.on),
    });
  }

  groups.sort((a, b) => b.totalCount - a.totalCount || a.title.localeCompare(b.title));

  return {
    totalCount: grants.skills.length,
    onCount: grants.skills.filter((s) => s.on).length,
    groups,
  };
}

export function filterAttachSkillsCatalog(
  catalog: ReturnType<typeof buildAttachSkillsCatalog>,
  input: Readonly<{
    query: string;
    filter: AgentAttachFilter;
    selectedGroupId: string | null;
  }>,
): AttachSkillPageSummary {
  const { query, filter, selectedGroupId } = input;
  const q = query.trim().toLowerCase();
  const visibleGroups = catalog.groups
    .filter((g) => Boolean(q) || !selectedGroupId || g.id === selectedGroupId)
    .map((g) => {
      if (!q && filter === "all") return g;
      const filtered = g.items.filter((item) => {
        if (filter === "on" && !item.on) return false;
        if (filter === "off" && item.on) return false;
        if (!q) return true;
        return item.searchText.includes(q);
      });
      return { ...g, items: filtered };
    })
    .filter((g) => g.items.length > 0);

  return {
    totalCount: catalog.totalCount,
    onCount: catalog.onCount,
    groups: catalog.groups,
    visibleGroups,
  };
}

export function selectAttachSkillsSummary(input: {
  grants: GrantsView | null;
  packs: readonly Pack[];
  foundSkills: readonly FoundSkill[];
  query: string;
  filter: AgentAttachFilter;
  selectedGroupId: string | null;
}): AttachSkillPageSummary {
  const catalog = buildAttachSkillsCatalog({
    grants: input.grants,
    packs: input.packs,
    foundSkills: input.foundSkills,
  });
  return filterAttachSkillsCatalog(catalog, {
    query: input.query,
    filter: input.filter,
    selectedGroupId: input.selectedGroupId,
  });
}

export function buildAttachToolsCatalog(input: {
  grants: GrantsView | null;
  hubEffective?: McpGrantEffectiveResponse | null;
}): Readonly<{
  totalCount: number;
  onCount: number;
  groups: readonly AttachToolGroupFact[];
}> {
  const { grants, hubEffective } = input;
  if (!grants) {
    return { totalCount: 0, onCount: 0, groups: [] };
  }

  const liveByProvider = new Map(
    (hubEffective?.providers ?? []).map((p) => [p.providerId, p]),
  );

  const skillsByServer = new Map<string, string[]>();
  for (const skill of grants.skills) {
    for (const req of skill.needs ?? []) {
      const list = skillsByServer.get(req);
      if (list) list.push(skill.name);
      else skillsByServer.set(req, [skill.name]);
    }
  }

  const groups: AttachToolGroupFact[] = [];
  let totalCount = 0;
  let onCount = 0;

  for (const server of grants.servers) {
    const lockedServer = server.locked;
    const displayServerName = serverTitle(server);
    const liveProv = liveByProvider.get(server.name) ?? null;

    let warning: string | null = null;
    if (liveProv && !liveProv.online) {
      const reasonText = `${liveProv.reason ?? ""} ${server.reason ?? ""}`;
      warning = AUTH_WARNING_RE.test(reasonText)
        ? "Sign in again"
        : "Offline";
    } else if (server.globalEnabled === false) {
      warning = server.reason?.trim() || "Turned off for everyone";
    } else if (server.reason && AUTH_WARNING_RE.test(server.reason)) {
      warning = "Sign in again";
    }

    const items: AttachToolItemFact[] = server.tools.map((tool) => {
      const wireName = `${server.name}__${tool.name}`;
      const displayToolName = toolTitle(tool.name);
      const on = Boolean(tool.allowed);
      const locked = Boolean(lockedServer || tool.canGrantForAgent === false);
      const capability = reportedToolCapability(tool as ToolWithOptionalAnnotations);
      return {
        id: `tool:${server.name}/${tool.name}`,
        wireName,
        rawName: tool.name,
        name: displayToolName,
        description: tool.description ?? "",
        serverId: server.name,
        serverName: displayServerName,
        on,
        locked,
        globalDisabled: tool.globalEnabled === false,
        blockedBy: tool.blockedBy ?? null,
        capability,
        skillsAsking: skillsByServer.get(server.name) ?? [],
        searchText: `${displayToolName} ${tool.name} ${wireName} ${tool.description ?? ""} ${displayServerName}`.toLowerCase(),
      };
    });

    totalCount += items.length;
    const serverOn = items.filter((i) => i.on).length;
    onCount += serverOn;
    const toggleable = items.filter((i) => !i.locked && !i.globalDisabled);
    const toggleableOn = toggleable.filter((i) => i.on).length;
    const bulk = computeBulkAction(toggleable.length, toggleableOn);

    groups.push({
      id: server.name,
      title: displayServerName,
      subtitle: server.locked
        ? "Always on for Nexus"
        : `${items.length} ${items.length === 1 ? "tool" : "tools"}`,
      warning,
      totalCount: items.length,
      onCount: serverOn,
      toggleableCount: toggleable.length,
      toggleableOnCount: toggleableOn,
      bulkActionLabel: bulk.label,
      bulkActionEnable: bulk.enable,
      items,
      ticks: items.map((i) => i.on),
      subgroups: null,
    });
  }

  return { totalCount, onCount, groups };
}

export function filterAttachToolsCatalog(
  catalog: ReturnType<typeof buildAttachToolsCatalog>,
  input: Readonly<{
    query: string;
    filter: AgentAttachFilter;
    selectedGroupId: string | null;
  }>,
): AttachToolPageSummary {
  const { query, filter, selectedGroupId } = input;
  const q = query.trim().toLowerCase();
  const visibleGroups = catalog.groups
    .filter((g) => Boolean(q) || !selectedGroupId || g.id === selectedGroupId)
    .map((g): AttachToolGroupFact => {
      const filtered =
        !q && filter === "all"
          ? g.items
          : g.items.filter((item) => {
              if (filter === "on" && !item.on) return false;
              if (filter === "off" && item.on) return false;
              if (!q) return true;
              return item.searchText.includes(q);
            });
      let subgroups: readonly AttachToolSubgroupFact[] | null = null;
      const reportedCount = filtered.filter((item) => item.capability !== null).length;
      if (
        filtered.length > TOOL_SUBGROUP_THRESHOLD &&
        reportedCount === filtered.length
      ) {
        const order: readonly ToolCapabilityBucket[] = ["changes", "reads", "deletes"];
        subgroups = order
          .map((bucket) => ({
            bucket,
            label: TOOL_CAPABILITY_LABELS[bucket],
            warning: bucket === "deletes" ? "Can delete things" : null,
            items: filtered.filter((item) => item.capability === bucket),
          }))
          .filter((sg) => sg.items.length > 0);
      }
      return { ...g, items: filtered, subgroups };
    })
    .filter((g) => g.items.length > 0);

  return {
    totalCount: catalog.totalCount,
    onCount: catalog.onCount,
    groups: catalog.groups,
    visibleGroups,
  };
}

export function selectAttachToolsSummary(input: {
  grants: GrantsView | null;
  hubEffective?: McpGrantEffectiveResponse | null;
  query: string;
  filter: AgentAttachFilter;
  selectedGroupId: string | null;
}): AttachToolPageSummary {
  const catalog = buildAttachToolsCatalog({
    grants: input.grants,
    hubEffective: input.hubEffective,
  });
  return filterAttachToolsCatalog(catalog, {
    query: input.query,
    filter: input.filter,
    selectedGroupId: input.selectedGroupId,
  });
}

export function selectAttachProjectsList(input: {
  allProjects: readonly ProjectName[];
  memberships: readonly Membership[];
  query: string;
}): readonly AttachProjectItemFact[] {
  const byId = new Map(input.memberships.map((m) => [m.projectId, m]));
  const combined = new Map<string, AttachProjectItemFact>();

  for (const project of input.allProjects) {
    const member = byId.get(project.id);
    combined.set(project.id, {
      projectId: project.id,
      name: project.name,
      isMember: Boolean(member),
      current: Boolean(member?.current),
      roleId: member?.roleId ?? null,
    });
  }
  for (const member of input.memberships) {
    if (!combined.has(member.projectId)) {
      combined.set(member.projectId, {
        projectId: member.projectId,
        name: humanProjectName(member.name, member.projectId),
        isMember: true,
        current: member.current,
        roleId: member.roleId,
      });
    }
  }

  const q = input.query.trim().toLowerCase();
  return [...combined.values()]
    .filter((p) => !q || p.name.toLowerCase().includes(q))
    .sort((a, b) => {
      if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
      if (a.current !== b.current) return a.current ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
}
