import {
  LensStoreError,
  type LensChangeEvent,
  type LensStoreTransport,
} from "@/threads/storage/transport";
import { PROJECTS_SUBJECT } from "./schema";

export type ProjectChangeKind =
  | "created"
  | "updated"
  | "deleted"
  | "member_added"
  | "member_removed"
  | "plugin_enabled"
  | "plugin_disabled"
  | "synced";

export interface ProjectChangeEvent {
  readonly kind: ProjectChangeKind;
  readonly projectId: string | null;
  readonly version: number | null;
  readonly seq: number;
  readonly revision: number;
  readonly mutationId: string | null;
  readonly timestampMs: number;
}

export type ProjectChangeListener = (event: ProjectChangeEvent) => void;

export interface ProjectEventBus {
  subscribe(listener: ProjectChangeListener): () => void;
  subscribeProject(projectId: string, listener: ProjectChangeListener): () => void;
  emit(event: ProjectChangeEvent): void;
  listenerCount(): number;
  clear(): void;
}

export function createProjectEventBus(
  onError?: (error: unknown) => void,
): ProjectEventBus {
  const allListeners = new Set<ProjectChangeListener>();
  const projectListeners = new Map<string, Set<ProjectChangeListener>>();

  function deliver(listeners: Iterable<ProjectChangeListener>, event: ProjectChangeEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        onError?.(error);
      }
    }
  }

  return {
    subscribe(listener) {
      allListeners.add(listener);
      return () => {
        allListeners.delete(listener);
      };
    },

    subscribeProject(projectId, listener) {
      let bucket = projectListeners.get(projectId);
      if (!bucket) {
        bucket = new Set();
        projectListeners.set(projectId, bucket);
      }
      bucket.add(listener);
      return () => {
        const current = projectListeners.get(projectId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) projectListeners.delete(projectId);
      };
    },

    emit(event) {
      deliver(allListeners, event);
      if (event.projectId === null) {
        for (const bucket of [...projectListeners.values()]) {
          deliver(bucket, event);
        }
        return;
      }
      const targeted = projectListeners.get(event.projectId);
      if (targeted) deliver(targeted, event);
    },

    listenerCount() {
      let total = allListeners.size;
      for (const bucket of projectListeners.values()) total += bucket.size;
      return total;
    },

    clear() {
      allListeners.clear();
      projectListeners.clear();
    },
  };
}

const KNOWN_KINDS = new Set<ProjectChangeKind>([
  "created",
  "updated",
  "deleted",
  "member_added",
  "member_removed",
  "plugin_enabled",
  "plugin_disabled",
  "synced",
]);

/** Encodes a change kind and project id into the bridge batch `operation` label. */
export function encodeProjectOperation(kind: ProjectChangeKind, projectId: string): string {
  return `project.${kind}:${projectId}`;
}

/** Decodes a bridge `LensChangeEvent.operation` back into kind + projectId. */
export function decodeProjectOperation(
  operation: string,
): { kind: ProjectChangeKind; projectId: string | null } {
  if (!operation.startsWith("project.")) {
    return { kind: "synced", projectId: null };
  }
  const rest = operation.slice("project.".length);
  const sep = rest.indexOf(":");
  if (sep === -1) {
    const kind = KNOWN_KINDS.has(rest as ProjectChangeKind)
      ? (rest as ProjectChangeKind)
      : "synced";
    return { kind, projectId: null };
  }
  const rawKind = rest.slice(0, sep) as ProjectChangeKind;
  const projectId = rest.slice(sep + 1) || null;
  return {
    kind: KNOWN_KINDS.has(rawKind) ? rawKind : "synced",
    projectId,
  };
}

export interface ProjectChangeStreamOptions {
  readonly transport: Pick<LensStoreTransport, "changes">;
  readonly bus: ProjectEventBus;
  readonly subject?: string;
  readonly waitMs?: number;
  readonly onError?: (error: unknown) => void;
}

export interface ProjectChangeStream {
  start(): void;
  stop(): void;
  /** Marks a locally-committed mutation so the change stream will not re-emit it. */
  recordLocalCommit(mutationId: string): void;
  isRunning(): boolean;
}

const MAX_RECENT_LOCAL = 512;

/**
 * Event-driven bridge from `LensStoreTransport.changes` into `ProjectEventBus`.
 * Uses blocking change-stream waits cancelled by AbortSignal — never timer polling.
 */
export function createProjectChangeStream(
  options: ProjectChangeStreamOptions,
): ProjectChangeStream {
  const subject = options.subject ?? PROJECTS_SUBJECT;
  const waitMs = options.waitMs ?? 20_000;
  const localMutations = new Set<string>();
  let controller: AbortController | null = null;
  let running = false;

  function rememberLocal(mutationId: string): void {
    localMutations.add(mutationId);
    if (localMutations.size > MAX_RECENT_LOCAL) {
      const oldest = localMutations.values().next().value;
      if (oldest !== undefined) localMutations.delete(oldest);
    }
  }

  function forwardRemote(raw: LensChangeEvent): void {
    if (localMutations.delete(raw.mutationId)) return;
    const { kind, projectId } = decodeProjectOperation(raw.operation);
    options.bus.emit({
      kind,
      projectId,
      version: null,
      seq: raw.seq,
      revision: raw.revision,
      mutationId: raw.mutationId,
      timestampMs: raw.committedAtMs,
    });
  }

  async function pump(signal: AbortSignal): Promise<void> {
    let cursor: { seq: number; bootEpoch: string } | null = null;
    try {
      while (!signal.aborted) {
        const page = await options.transport.changes(
          cursor
            ? {
                subject,
                afterSeq: cursor.seq,
                expectedBootEpoch: cursor.bootEpoch,
                waitMs,
              }
            : {
                subject,
                afterSeq: 0,
                waitMs: 0,
                limit: 1,
              },
          signal,
        );
        if (signal.aborted) return;

        if (!cursor) {
          cursor = { seq: page.latestSeq, bootEpoch: page.bootEpoch };
          continue;
        }

        if (page.gap || page.bootEpoch !== cursor.bootEpoch) {
          cursor = { seq: page.latestSeq, bootEpoch: page.bootEpoch };
          options.bus.emit({
            kind: "synced",
            projectId: null,
            version: null,
            seq: page.latestSeq,
            revision: page.currentRevision,
            mutationId: null,
            timestampMs: Date.now(),
          });
          continue;
        }

        cursor.seq = Math.max(cursor.seq, page.nextSeq);
        for (const event of page.events) {
          forwardRemote(event);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof LensStoreError && error.kind === "unavailable") {
        options.onError?.(error);
        return;
      }
      options.onError?.(error);
    } finally {
      if (controller?.signal === signal) {
        running = false;
        controller = null;
      }
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      controller = new AbortController();
      void pump(controller.signal);
    },
    stop() {
      if (!controller) return;
      running = false;
      const current = controller;
      controller = null;
      current.abort();
    },
    recordLocalCommit(mutationId) {
      rememberLocal(mutationId);
    },
    isRunning() {
      return running;
    },
  };
}
