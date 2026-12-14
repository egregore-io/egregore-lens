import { useEffect, useSyncExternalStore } from "react";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import { lensRuntimeVisitFor } from "@/runtime/LensRuntimeProvider";
import type { ProjectRepoBranchesResult } from "@/runtime/types/projects";
import type { WorkspaceResource } from "./projectWorkspaces";
import { refusalText } from "./repoBranchesModel";

type ReadState =
  | Readonly<{ phase: "loading"; result: null; error: null }>
  | Readonly<{ phase: "ready"; result: ProjectRepoBranchesResult; error: null }>
  | Readonly<{ phase: "error"; result: null; error: string }>;

const LOADING: ReadState = { phase: "loading", result: null, error: null };
const MAX_RETAINED = 48;
const caches = new WeakMap<LensRuntimeContract, Map<string, RepoRead>>();
const handled = new WeakMap<Event, LensRuntimeContract>();

// The result includes linked clones, worktrees and assignments, not just the
// checked-out branch. Reuse across equivalent project detail refreshes only.
export function repoWorkspaceKey(workspaces: readonly WorkspaceResource[]) {
  return JSON.stringify(workspaces.map(w => [w.project_id, w.id, w.kind, w.path, w.label, w.metadata?.assigned_agent]));
}

class RepoRead {
  private readonly listeners = new Set<() => void>();
  private sequence = 0;
  private pending = false;
  private state: ReadState = LOADING;
  readonly visit: number | null;

  constructor(
    private readonly runtime: LensRuntimeContract,
    readonly projectId: string,
    readonly resourceId: string,
    private readonly path: string | null | undefined,
  ) {
    this.visit = lensRuntimeVisitFor(runtime);
  }

  get mounted() { return this.listeners.size > 0; }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  snapshot = () => this.state;
  private publish(next: ReadState) {
    this.state = next;
    for (const notify of this.listeners) notify();
  }
  invalidate() {
    this.sequence++;
    this.pending = false;
    if (this.mounted) this.read();
    else this.state = LOADING;
  }

  // Reuse a successful snapshot on mount until a project change. Opening the list and Refresh
  // still verify disk state through the host. Never retain a refusal.
  read = (fresh = true) => {
    if (this.pending || (!fresh && this.state.phase === "ready")) return;
    const sequence = ++this.sequence;
    this.pending = true;
    this.publish(LOADING);
    const current = () => this.sequence === sequence && lensRuntimeVisitFor(this.runtime) === this.visit;
    void Promise.resolve().then(() => this.runtime.projects.repoBranches(this.projectId, this.resourceId))
      .then(result => {
        if (!current()) return;
        if (result.project_id !== this.projectId || result.resource_id !== this.resourceId ||
          (this.path && result.path !== this.path)) throw new Error("The linked repository changed.");
        this.pending = false;
        this.publish({ phase: "ready", result, error: null });
      }).catch(error => {
        if (!current()) return;
        this.pending = false;
        this.publish({ phase: "error", result: null, error: refusalText(error) });
      });
  };
}

const emptySubscribe = () => () => {};
const emptySnapshot = () => LOADING;
const emptyRead = () => {};

export function useRepoRead(runtime: LensRuntimeContract | null, workspace: WorkspaceResource | undefined, linkedKey: string) {
  let reader: RepoRead | undefined;
  if (runtime && workspace?.kind === "repo" && workspace.project_id) {
    let cache = caches.get(runtime);
    if (!cache) caches.set(runtime, cache = new Map());
    const key = JSON.stringify([lensRuntimeVisitFor(runtime), workspace.project_id, workspace.id, workspace.path, linkedKey]);
    reader = cache.get(key);
    if (!reader) {
      reader = new RepoRead(runtime, workspace.project_id, workspace.id, workspace.path);
      for (const [candidate, read] of cache) {
        if (cache.size < MAX_RETAINED) break;
        if (!read.mounted) cache.delete(candidate);
      }
      cache.set(key, reader);
    }
  }
  const state = useSyncExternalStore(reader?.subscribe ?? emptySubscribe, reader?.snapshot ?? emptySnapshot, emptySnapshot);
  useEffect(() => { reader?.read(false); }, [reader]);
  return { state, read: reader?.read ?? emptyRead };
}

// Called by the dashboard's existing project-event subscription. Page reads,
// ticket edits and unrelated projects do not invalidate local Git state.
export function invalidateProjectBranches(runtime: LensRuntimeContract, event: Event) {
  const data = (event as CustomEvent<Record<string, unknown>>).detail;
  if (!data || typeof data !== "object" || typeof data.id !== "string" || handled.get(event) === runtime) return;
  if (!["resource_added", "resource_updated", "resource_removed", "runtime_link_added", "runtime_link_removed"]
    .some(field => field in data)) return;
  handled.set(event, runtime);
  const cache = caches.get(runtime);
  if (!cache) return;
  for (const [key, reader] of cache) {
    if (reader.projectId !== data.id || reader.visit !== lensRuntimeVisitFor(runtime)) continue;
    if (!reader.mounted) cache.delete(key);
    else reader.invalidate();
  }
}
