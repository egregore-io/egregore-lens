/**
 * Thin composition hook for the Obsidian Deco Attach sub-pages
 * (Skills, Tools, Projects) of an agent.
 *
 * Reads all facts UP from shared per-kind stores (`NexusStore`,
 * `agentGrantsStore`, `agentProjectsStore`, `skillCatalogStore`), computes pure
 * projections in `agentAttachModel`, and keeps commands apart in
 * `agentAttachCommands`.
 */

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import {
  buildAttachSkillsCatalog,
  buildAttachToolsCatalog,
  filterAttachSkillsCatalog,
  filterAttachToolsCatalog,
  selectAttachProjectsList,
  type AgentAttachFilter,
  type AgentAttachKind,
  type AttachProjectItemFact,
  type AttachSkillPageSummary,
  type AttachToolPageSummary,
} from "./agentAttachModel";
import { useAgentGrantsEntry } from "./agentGrantsStore";
import { grantsView } from "./agentProfileModel";
import { useAgentProjectsFact } from "./agentProjectsStore";
import { memberProject } from "./components/NexusDirectory";
import { agentWideConfig } from "./components/profile/skillScopes";
import { useNexusSnapshot } from "./hooks";
import { harnessKind, isRemoteMember, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";
import { getSkillCatalogStore, useSkillCatalogFact } from "./skillCatalogStore";

export type AgentAttachViewModel = Readonly<{
  kind: AgentAttachKind;
  offline: boolean;
  readOnly: boolean;
  hubReadOnly: boolean;
  nextBootRequired: boolean;
  grantsStatus: "idle" | "loading" | "ready" | "unavailable";
  projectsStatus: "idle" | "loading" | "ready" | "unavailable";
  gatewayUrl: string | null;
  sessionStartedAt: number | null;
  query: string;
  filter: AgentAttachFilter;
  selectedGroupId: string | null;
  selectedItemId: string | null;
  skills: AttachSkillPageSummary;
  tools: AttachToolPageSummary;
  projects: readonly AttachProjectItemFact[];
  projectReads: ReturnType<typeof useAgentProjectsFact>["projectReads"];
  selectedSkillText: string | null;
  selectedSkillTextStatus: "idle" | "loading" | "ready" | "unavailable";
  setQuery: (q: string) => void;
  setFilter: (f: AgentAttachFilter) => void;
  setSelectedGroupId: (id: string | null) => void;
  setSelectedItemId: (id: string | null) => void;
}>;

export function useAgentAttach(
  ui: NexusUi,
  member: NexusMember,
  options: Readonly<{
    kind: AgentAttachKind;
    initialGroupId?: string | null;
    initialItemId?: string | null;
  }>,
): AgentAttachViewModel {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const remote = isRemoteMember(member);
  const agentId = member.agentId ?? null;
  const harness = harnessKind(member.agent ?? "");
  const gatewayUrl = snapshot.status?.gatewayUrl ?? null;
  const runtime = snapshot.runtimes.find(
    (r) => r.agentId === agentId && r.runtimeId === member.sessionId,
  );
  const cwd = runtime?.cwd ?? null;
  const currentProjectName = memberProject(member) ?? null;

  const [query, setQueryState] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [, startFilterTransition] = useTransition();
  const [filter, setFilter] = useState<AgentAttachFilter>("all");
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(
    options.initialGroupId ?? null,
  );
  const [selectedItemId, setSelectedItemId] = useState<string | null>(
    options.initialItemId ?? null,
  );

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    startFilterTransition(() => {
      setAppliedQuery(next);
    });
  }, []);

  useEffect(() => {
    setQueryState("");
    setAppliedQuery("");
    setFilter("all");
    setSelectedGroupId(options.initialGroupId ?? null);
    setSelectedItemId(options.initialItemId ?? null);
  }, [options.kind, options.initialGroupId, options.initialItemId, agentId]);

  const grantsEntry = useAgentGrantsEntry(ui, {
    agentId,
    harness,
    cwd,
    remote,
    sessionId: member.sessionId ?? null,
    startedAt: runtime?.startedAt ?? null,
  });

  const projectsFact = useAgentProjectsFact(ui, {
    agentId,
    harness,
    cwd,
    gatewayUrl,
    currentProjectName,
    baseConfig: grantsEntry.config,
    remote,
    enabled:
      !offline &&
      grantsEntry.status !== "idle" &&
      grantsEntry.status !== "loading",
  });

  const localFolders = useMemo(
    () =>
      snapshot.runtimes
        .filter((r) => Boolean(r.cwd) && !r.remote)
        .map((r) => r.cwd!),
    [snapshot.runtimes],
  );

  const catalog = useSkillCatalogFact(ui, localFolders, {
    enabled: options.kind === "skills" && !offline,
  });

  const view = useMemo(
    () =>
      grantsEntry.library && agentId
        ? grantsView(
            grantsEntry.library,
            agentWideConfig(grantsEntry.config, agentId),
            agentId,
            grantsEntry.hubEffective,
            grantsEntry.toolRequirements,
          )
        : null,
    [
      grantsEntry.library,
      grantsEntry.config,
      grantsEntry.hubEffective,
      grantsEntry.toolRequirements,
      agentId,
    ],
  );

  const skillsCatalog = useMemo(
    () =>
      buildAttachSkillsCatalog({
        grants: view,
        packs: catalog.packs,
        foundSkills: catalog.foundSkills,
      }),
    [view, catalog.packs, catalog.foundSkills],
  );

  const skills = useMemo(
    () =>
      filterAttachSkillsCatalog(skillsCatalog, {
        query: appliedQuery,
        filter,
        selectedGroupId,
      }),
    [skillsCatalog, appliedQuery, filter, selectedGroupId],
  );

  const toolsCatalog = useMemo(
    () =>
      buildAttachToolsCatalog({
        grants: view,
        hubEffective: grantsEntry.hubEffective,
      }),
    [view, grantsEntry.hubEffective],
  );

  const tools = useMemo(
    () =>
      filterAttachToolsCatalog(toolsCatalog, {
        query: appliedQuery,
        filter,
        selectedGroupId,
      }),
    [toolsCatalog, appliedQuery, filter, selectedGroupId],
  );

  const projects = useMemo(
    () =>
      selectAttachProjectsList({
        allProjects: projectsFact.allProjects,
        memberships: projectsFact.memberships,
        query: appliedQuery,
      }),
    [projectsFact.allProjects, projectsFact.memberships, appliedQuery],
  );

  // On-demand SKILL.md load for the currently inspected skill
  const selectedSkillItem = useMemo(() => {
    if (options.kind !== "skills" || !selectedItemId) return null;
    for (const g of skills.groups) {
      const hit = g.items.find((i) => i.id === selectedItemId);
      if (hit) return hit;
    }
    return null;
  }, [options.kind, selectedItemId, skills.groups]);

  useEffect(() => {
    if (!selectedSkillItem?.foundSkillId) return;
    getSkillCatalogStore(ui).ensureSkillText(selectedSkillItem.foundSkillId);
  }, [ui, selectedSkillItem?.foundSkillId]);

  const selectedSkillId = selectedSkillItem?.foundSkillId ?? null;
  const hasSkillTextEntry =
    selectedSkillId !== null &&
    Object.prototype.hasOwnProperty.call(catalog.skillTextById, selectedSkillId);
  const selectedSkillTextEntry =
    selectedSkillId !== null ? catalog.skillTextById[selectedSkillId] : undefined;
  const selectedSkillText = selectedSkillTextEntry?.text ?? null;
  const selectedSkillTextStatus: "idle" | "loading" | "ready" | "unavailable" =
    selectedSkillId === null
      ? "idle"
      : !hasSkillTextEntry
        ? "loading"
        : selectedSkillTextEntry === null
          ? "unavailable"
          : "ready";

  return {
    kind: options.kind,
    offline,
    readOnly: grantsEntry.summary.readOnly || offline || remote,
    hubReadOnly: grantsEntry.summary.hubReadOnly || offline || remote,
    nextBootRequired: grantsEntry.summary.nextBootRequired,
    grantsStatus: grantsEntry.status,
    projectsStatus: projectsFact.status,
    gatewayUrl,
    sessionStartedAt: runtime?.startedAt ?? null,
    query,
    filter,
    selectedGroupId,
    selectedItemId,
    skills,
    tools,
    projects,
    projectReads: projectsFact.projectReads,
    selectedSkillText,
    selectedSkillTextStatus,
    setQuery,
    setFilter,
    setSelectedGroupId,
    setSelectedItemId,
  };
}
