// Test-only fake of the Lens backend behind `window.lensElectron`, for the
// action-item and comment thread commands (comments: fakeCommentsStore.ts).
// It mirrors lens/domains/projects/action_items.py: a
// write commits, then emit_change sends `action_items_changed` as an AG-UI
// CUSTOM frame on the global `agui` channel, then the command returns. Like
// the backend, an update stamps its own `updatedAt` (and `completedAt` when
// the status becomes done), so an echo of a client save never equals what the
// client sent byte for byte. Reads can be held to stage stale or late results.
import type { LensActionItemsRuntime, LensCommentsRuntime } from "../../LensRuntimeContract";
import * as domain from "../../implementations/tauriDomains";
import type { ActionTrack, PersistedActionItem, ProjectMeta } from "../../implementations/tauriDomains";
import { createFakeCommentsStore } from "./fakeCommentsStore";

function defaultProjectMeta(): Array<[string, ProjectMeta]> {
  return [
    ["p1", { id: "p1", name: "Project One", created_at: 1, updated_at: 1, session_count: 0 }],
    ["p2", { id: "p2", name: "Project Two", created_at: 1, updated_at: 1, session_count: 0 }],
  ];
}

type Handler = (payload: unknown) => void;

/**
 * The real `actionItems` runtime bindings (every verb, tracks included), so a
 * test runtime routes through the real domain functions to the fake backend
 * behind `window.lensElectron`.
 */
export function domainActionItemsRuntime(): LensActionItemsRuntime {
  return {
    list: domain.listActionItems,
    create: domain.createActionItem,
    update: domain.updateActionItem,
    delete: domain.deleteActionItem,
    listTracks: domain.listActionTracks,
    createTrack: domain.createActionTrack,
    updateTrack: domain.updateActionTrack,
    reorderTracks: domain.reorderActionTracks,
    deleteTrack: domain.deleteActionTrack,
  };
}

/** The real `comments` runtime bindings over the same fake backend. */
export function domainCommentsRuntime(): LensCommentsRuntime {
  return {
    listThreads: domain.listCommentThreads,
    listEntries: domain.listCommentEntries,
    openThread: domain.openCommentThread,
    append: domain.appendComment,
    closeThread: domain.closeCommentThread,
    reopenThread: domain.reopenCommentThread,
    listRecipients: domain.listCommentRecipients,
    addRecipient: domain.addCommentRecipient,
    removeRecipient: domain.removeCommentRecipient,
  };
}

export type FakeActionItemsBackend = ReturnType<typeof createFakeActionItemsBackend>;

export function createFakeActionItemsBackend() {
  const channels = new Map<string, Set<Handler>>();
  const table = new Map<string, PersistedActionItem>();
  /** action_tracks, as action_tracks.py keeps them. */
  const tracks = new Map<string, ActionTrack>();
  const projects = new Set<string>(["p1", "p2"]);
  /** projects rows as projects.list_projects serves them, in list order. */
  const projectMeta = new Map<string, ProjectMeta>(defaultProjectMeta());
  const trackCounter = { value: 0 };
  const state = {
    listCalls: 0,
    updateCalls: [] as Array<{ id: string; patch: Record<string, unknown> }>,
    hold: false,
    held: [] as Array<() => void>,
    clock: 1_000_000,
    /** When set, projects.action_items_list rejects with it (backend offline). */
    failList: null as Error | null,
    /** When set, projects.action_tracks_list rejects with it. */
    failTrackList: null as Error | null,
    trackListCalls: 0,
    holdTracks: false,
    heldTracks: [] as Array<() => void>,
    projectListCalls: 0,
    /** When set, projects.list_projects is held: it answers with the rows as they were when it was asked. */
    holdProjects: false,
    heldProjects: [] as Array<() => void>,
    /** When set, projects.action_item_delete rejects with it (any refusal text). */
    failDelete: null as Error | null,
    holdDeletes: false,
    heldDeletes: [] as Array<() => void>,
    /** Every command received, in order (to prove what was and was not called). */
    calls: [] as Array<{ command: string; args: Record<string, unknown> }>,
  };

  function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  function emitFrame(name: string, value: Record<string, unknown>) {
    const frame = `data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`;
    for (const handler of channels.get("agui") ?? []) handler(frame);
  }


  function fail(command: string, message: string): never {
    throw new Error(`${command}: ${message}`);
  }

  function projectTracks(projectId: string): ActionTrack[] {
    return [...tracks.values()]
      .filter((track) => track.project_id === projectId)
      .sort((a, b) => a.position - b.position || a.created_at - b.created_at);
  }

  function trackName(command: string, value: unknown): string {
    const name = String(value ?? "").trim();
    if (!name) fail(command, "track name cannot be empty");
    if ([...name].length > 120) fail(command, "track name exceeds 120 characters");
    return name;
  }

  function trackEvent(change: string, track: ActionTrack, extra: Record<string, unknown> = {}) {
    emitFrame("action_items_changed", {
      kind: "track",
      change,
      trackId: track.id,
      projectId: track.project_id,
      ...extra,
    });
  }

  /** As _require_track_of_project. */
  function requireTrackOfProject(command: string, trackId: string, projectId: string) {
    if (!projectId) fail(command, "an action item needs a project to have a track");
    const track = tracks.get(trackId);
    if (!track) fail(command, `action track not found: ${trackId}`);
    if (track.project_id !== projectId) fail(command, `action track ${trackId} belongs to another project`);
  }

  /** As _resolve_update_track: an unchanged trackId is an echo, not a request. */
  function resolveUpdateTrack(
    command: string,
    previous: PersistedActionItem,
    patch: Record<string, unknown>,
    projectId: string,
  ): string | null {
    const oldTrack = previous.trackId ?? null;
    const supplied = "trackId" in patch;
    const raw = patch.trackId;
    const requested = supplied ? (typeof raw === "string" && raw.trim() ? raw.trim() : null) : oldTrack;
    const isRequest = supplied && requested !== oldTrack;
    if (isRequest && requested !== null) {
      requireTrackOfProject(command, requested, projectId);
      return requested;
    }
    if (projectId !== (previous.egregoreProjectId ?? "")) return null;
    return requested;
  }

  const comments = createFakeCommentsStore({
    emitFrame,
    tasks: table,
    now: () => {
      state.clock += 1000;
      return state.clock;
    },
  });

  async function invoke(command: string, args: Record<string, unknown>) {
    state.calls.push({ command, args: clone(args) });
    switch (command) {
      case "projects.list_projects": {
        state.projectListCalls += 1;
        const listed = [...projectMeta.values()].map(clone);
        if (state.holdProjects) await new Promise<void>((resolve) => state.heldProjects.push(resolve));
        return { projects: listed };
      }
      case "projects.action_items_list": {
        state.listCalls += 1;
        if (state.failList) throw state.failList;
        const items = [...table.values()]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(clone);
        if (state.hold) await new Promise<void>((resolve) => state.held.push(resolve));
        return { items };
      }
      case "projects.action_item_create": {
        const item = clone(args.item as PersistedActionItem);
        const trackId = typeof item.trackId === "string" && item.trackId.trim() ? item.trackId.trim() : null;
        if (trackId) requireTrackOfProject(command, trackId, item.egregoreProjectId ?? "");
        item.trackId = trackId;
        table.set(item.id, item);
        emitFrame("action_items_changed", {
          id: item.id,
          created: true,
          ...(trackId ? { trackId } : {}),
        });
        return clone(item);
      }
      case "projects.action_item_update": {
        const id = String(args.id);
        const previous = table.get(id);
        if (!previous) throw new Error(`action item not found: ${id}`);
        const patch = { ...(args.patch as Record<string, unknown>) };
        state.updateCalls.push({ id, patch: clone(patch) });
        state.clock += 1000;
        patch.updatedAt = state.clock;
        if (patch.status === "done" && !patch.completedAt) patch.completedAt = state.clock;
        const item = { ...previous, ...patch, id } as PersistedActionItem;
        item.trackId = resolveUpdateTrack(command, previous, patch, item.egregoreProjectId ?? "");
        table.set(id, item);
        const previousTrack = previous.trackId ?? null;
        emitFrame("action_items_changed", {
          id,
          updated: true,
          ...(previousTrack !== item.trackId
            ? { trackChanged: true, trackId: item.trackId, previousTrackId: previousTrack }
            : {}),
        });
        return clone(item);
      }
      case "projects.action_item_delete": {
        const id = String(args.id);
        if (state.holdDeletes) await new Promise<void>((resolve) => state.heldDeletes.push(resolve));
        if (state.failDelete) throw state.failDelete;
        // As the backend: a task with comment threads is deleted only with
        // delete_threads, and then its threads go in the same write.
        const threadCount = comments.taskThreadCount(id);
        if (threadCount > 0 && args.delete_threads !== true) {
          const noun = threadCount === 1 ? "comment thread" : "comment threads";
          throw new Error(
            `${command}: action item ${id} has ${threadCount} ${noun}; pass delete_threads to delete them with it`,
          );
        }
        const threadsDeleted = threadCount > 0 ? comments.deleteTaskThreads(id) : 0;
        table.delete(id);
        emitFrame("action_items_changed", {
          id,
          deleted: true,
          ...(threadsDeleted ? { threadsDeleted } : {}),
        });
        if (threadsDeleted) {
          emitFrame("comment_threads_changed", {
            threadId: null,
            subjectKind: "task",
            subjectKey: id,
            change: "subject_deleted",
            threadCount: threadsDeleted,
          });
        }
        return true;
      }
      case "projects.action_tracks_list": {
        state.trackListCalls += 1;
        if (state.failTrackList) throw state.failTrackList;
        const projectId = args.project_id;
        const listed = (
          typeof projectId === "string"
            ? projectTracks(projectId)
            : [...projects].flatMap((id) => projectTracks(id))
        ).map(clone);
        if (state.holdTracks) await new Promise<void>((resolve) => state.heldTracks.push(resolve));
        return { tracks: listed };
      }
      case "projects.action_track_create": {
        const projectId = String(args.project_id ?? "");
        if (!projects.has(projectId)) fail(command, `project not found: ${projectId}`);
        const name = trackName(command, args.name);
        trackCounter.value += 1;
        state.clock += 1000;
        const track: ActionTrack = {
          id: `track-${trackCounter.value}`,
          ref: `TR-${trackCounter.value}`,
          project_id: projectId,
          name,
          summary: typeof args.summary === "string" ? args.summary : "",
          position: projectTracks(projectId).length,
          state: "active",
          created_at: state.clock,
          updated_at: state.clock,
        };
        tracks.set(track.id, track);
        trackEvent("created", track);
        return clone(track);
      }
      case "projects.action_track_update": {
        const track = tracks.get(String(args.id));
        if (!track) fail(command, `action track not found: ${String(args.id)}`);
        if (args.state !== undefined && args.state !== "active" && args.state !== "archived") {
          fail(command, "invalid track state: must be active or archived");
        }
        const next: ActionTrack = {
          ...track,
          ...(args.name !== undefined ? { name: trackName(command, args.name) } : {}),
          ...(args.summary !== undefined ? { summary: String(args.summary) } : {}),
          ...(args.state !== undefined ? { state: args.state as ActionTrack["state"] } : {}),
          updated_at: (state.clock += 1000),
        };
        tracks.set(next.id, next);
        trackEvent("updated", next);
        return clone(next);
      }
      case "projects.action_tracks_reorder": {
        const projectId = String(args.project_id ?? "");
        const ids = (args.track_ids as string[]) ?? [];
        const current = projectTracks(projectId).map((track) => track.id);
        const exact =
          ids.length === current.length &&
          new Set(ids).size === ids.length &&
          ids.every((id) => current.includes(id));
        if (!exact) fail(command, "track_ids must list every track of the project exactly once");
        ids.forEach((id, position) => {
          const track = tracks.get(id)!;
          tracks.set(id, { ...track, position });
        });
        emitFrame("action_items_changed", {
          kind: "track",
          change: "reordered",
          projectId,
          trackIds: ids,
        });
        return { tracks: projectTracks(projectId).map(clone) };
      }
      case "projects.action_track_delete": {
        const track = tracks.get(String(args.id));
        if (!track) fail(command, `action track not found: ${String(args.id)}`);
        let cleared = 0;
        for (const [id, item] of table) {
          if (item.trackId === track.id) {
            table.set(id, { ...item, trackId: null, updatedAt: (state.clock += 1000) });
            cleared += 1;
          }
        }
        tracks.delete(track.id);
        projectTracks(track.project_id).forEach((other, position) =>
          tracks.set(other.id, { ...other, position }),
        );
        trackEvent("deleted", track, { clearedTaskCount: cleared });
        return { id: track.id, project_id: track.project_id, cleared_task_count: cleared };
      }
      default: {
        if (command.startsWith("comments.")) {
          const handled = await comments.handle(command, args);
          if (handled !== undefined) return handled;
        }
        throw new Error(`unexpected command ${command}`);
      }
    }
  }

  return {
    channels,
    table,
    tracks,
    projects,
    state,
    comments,
    emitFrame,
    install() {
      window.lensElectron = {
        invoke: (command: string, args?: Record<string, unknown>) =>
          invoke(command, args ?? {}),
        on: (event: string, handler: Handler) => {
          const set = channels.get(event) ?? new Set<Handler>();
          set.add(handler);
          channels.set(event, set);
          return () => set.delete(handler);
        },
      } as unknown as NonNullable<Window["lensElectron"]>;
    },
    releaseHeld(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.held.splice(0, count)) resolve();
    },
    releaseHeldDeletes(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldDeletes.splice(0, count)) resolve();
    },
    releaseHeldTracks(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldTracks.splice(0, count)) resolve();
    },
    releaseHeldProjects(count = Number.POSITIVE_INFINITY) {
      for (const resolve of state.heldProjects.splice(0, count)) resolve();
    },
    projectMeta,
    /** Add a project (appended to the list), as projects.create_project; emits projects_changed when asked. */
    seedProject(meta: Pick<ProjectMeta, "id" | "name"> & Partial<ProjectMeta>, { emit = false } = {}) {
      projects.add(meta.id);
      projectMeta.set(meta.id, { created_at: 1, updated_at: 1, session_count: 0, ...meta });
      if (emit) emitFrame("projects_changed", { id: meta.id, created: true });
    },
    /** Rename a project and emit projects_changed after the write, as projects.update_project. */
    renameProject(id: string, name: string) {
      const current = projectMeta.get(id);
      if (!current) throw new Error(`project not found: ${id}`);
      projectMeta.set(id, { ...current, name, updated_at: current.updated_at + 1 });
      emitFrame("projects_changed", { id, updated: true });
    },
    /** Store a track directly, as the backend holds it. */
    seedTrack(input: Partial<ActionTrack> & Pick<ActionTrack, "project_id" | "name">): ActionTrack {
      trackCounter.value += 1;
      const track: ActionTrack = {
        id: input.id ?? `track-${trackCounter.value}`,
        ref: input.ref ?? `TR-${trackCounter.value}`,
        summary: "",
        position: projectTracks(input.project_id).length,
        state: "active",
        created_at: trackCounter.value,
        updated_at: trackCounter.value,
        ...input,
      };
      tracks.set(track.id, track);
      return clone(track);
    },
    reset() {
      channels.clear();
      table.clear();
      state.listCalls = 0;
      state.updateCalls = [];
      state.hold = false;
      state.held = [];
      state.clock = 1_000_000;
      state.failList = null;
      state.calls = [];
      state.failTrackList = null;
      state.failDelete = null;
      state.holdDeletes = false;
      state.heldDeletes = [];
      state.trackListCalls = 0;
      state.holdTracks = false;
      state.heldTracks = [];
      tracks.clear();
      projects.clear();
      projects.add("p1");
      projects.add("p2");
      projectMeta.clear();
      for (const [id, meta] of defaultProjectMeta()) projectMeta.set(id, meta);
      state.projectListCalls = 0;
      state.holdProjects = false;
      state.heldProjects = [];
      trackCounter.value = 0;
      comments.reset();
    },
  };
}
