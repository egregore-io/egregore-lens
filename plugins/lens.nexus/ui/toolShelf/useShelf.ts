// What the pages of MCPs and of Skills read from, and how a change there is made.
import { humanRoleName } from "@/lib/humanLabels";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCachedProjectsList } from "@/stores/projects/projectReadCache";
import { useProjectsListReader } from "@/stores/extensions/extensionRuntime";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { useNexusSnapshot } from "../hooks";
import { isHumanMember, isRemoteMember, visibleMembers } from "../model";
import type { NexusUi } from "../runtime";
import type { Agent, People } from "./whoHas";

/** The agents of this computer, and the projects and roles they may be in. */
export function usePeople(ui: NexusUi): People {
  const { members } = useNexusSnapshot(ui.store);
  const [projects, setProjects] = useState<People["projects"]>(() => getCachedProjectsList(null) ?? []);
  const readProjects = useProjectsListReader();
  const roles = useJobRoles();
  useEffect(() => {
    let live = true;
    void Promise.resolve(readProjects?.()).then((result) => { if (live && result) setProjects(result.projects.map(({ id, name }) => ({ id, name }))); }, () => undefined);
    return () => { live = false; };
  }, [readProjects]);
  return useMemo(() => {
    const found = new Map<string, Agent>();
    for (const member of visibleMembers(members))
      if (member.agentId && !isHumanMember(member) && !isRemoteMember(member)) found.set(member.agentId, { agentId: member.agentId, name: member.name });
    const agents = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { agents, projects, roles, names: {
      project: (id) => projects.find((project) => project.id === id)?.name ?? "a project that is gone",
      role: (id) => humanRoleName(resolveJobRole(roles, id)?.label, id),
      agent: (id) => agents.find((agent) => agent.agentId === id)?.name ?? "an agent that is gone",
    } };
  }, [members, projects, roles]);
}

export type Change = (run: () => Promise<unknown>) => Promise<boolean>;
export type Shelf<S> = Readonly<{ sources: S | null; error: string | null; busy: boolean; change: Change; again: () => Promise<void> }>;

/** Reads when the page opens, when `load` is a new one and after a change here. `failed` says that it did not work. */
export function useShelf<S>(load: () => Promise<S>, failed: string, inWords: (failure: unknown) => string): Shelf<S> {
  const [sources, setSources] = useState<S | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const turn = useRef(0);
  const again = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const read = await load();
      if (mine !== turn.current) return;
      setSources(read);
      setError(null);
    } catch {
      if (mine === turn.current) setError(failed);
    }
  }, [load, failed]);
  useEffect(() => {
    void again();
    return () => { turn.current += 1; };
  }, [again]);
  const change: Change = async (run) => {
    setBusy(true);
    try {
      await run();
      await again();
      return true;
    } catch (failure) {
      await again();
      setError(inWords(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { sources, error, busy, change, again };
}
