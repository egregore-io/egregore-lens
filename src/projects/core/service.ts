import type { LensStoreTransport } from "@/threads/storage/transport";
import {
  createProjectChangeStream,
  createProjectEventBus,
  type ProjectChangeListener,
  type ProjectEventBus,
} from "./events";
import type {
  AddMemberInput,
  CreateProjectInput,
  DeleteProjectInput,
  DeleteProjectResult,
  PluginToggleInput,
  Project,
  RemoveMemberInput,
  UpdateProjectInput,
} from "./schema";
import { ProjectStore, type ProjectWriteOutcome } from "./store";

export interface ProjectServiceOptions {
  readonly transport: LensStoreTransport;
  readonly subject?: string;
  readonly bus?: ProjectEventBus;
  readonly now?: () => number;
  readonly idGenerator?: () => string;
  readonly changeWaitMs?: number;
  readonly onError?: (error: unknown) => void;
}

export interface ProjectService {
  listProjects(): Promise<Project[]>;
  getProject(projectId: string): Promise<Project | null>;
  getProjectEnabledPlugins(projectId: string): Promise<readonly string[]>;
  createProject(input: CreateProjectInput): Promise<Project>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<Project>;
  deleteProject(projectId: string, input?: DeleteProjectInput): Promise<DeleteProjectResult>;
  addMember(projectId: string, input: AddMemberInput): Promise<Project>;
  removeMember(projectId: string, input: RemoveMemberInput): Promise<Project>;
  enablePlugin(projectId: string, input: PluginToggleInput): Promise<Project>;
  disablePlugin(projectId: string, input: PluginToggleInput): Promise<Project>;
  subscribeChanges(listener: ProjectChangeListener): () => void;
  subscribeProject(projectId: string, listener: ProjectChangeListener): () => void;
  start(): void;
  stop(): void;
}

export function createProjectService(options: ProjectServiceOptions): ProjectService {
  const bus = options.bus ?? createProjectEventBus(options.onError);
  const stream = createProjectChangeStream({
    transport: options.transport,
    bus,
    subject: options.subject,
    waitMs: options.changeWaitMs,
    onError: options.onError,
  });
  const store = new ProjectStore({
    transport: options.transport,
    subject: options.subject,
    now: options.now,
    idGenerator: options.idGenerator,
    onMutationStart: (mutationId) => stream.recordLocalCommit(mutationId),
  });

  function notify<T>(outcome: ProjectWriteOutcome<T>): T {
    if (outcome.mutated) {
      stream.recordLocalCommit(outcome.mutationId);
      bus.emit({
        kind: outcome.kind,
        projectId: outcome.projectId,
        version: outcome.version,
        seq: outcome.seq,
        revision: outcome.revision,
        mutationId: outcome.mutationId,
        timestampMs: outcome.committedAtMs,
      });
    }
    return outcome.value;
  }

  return {
    listProjects: () => store.list(),
    getProject: (projectId) => store.get(projectId),
    getProjectEnabledPlugins: async (projectId) => {
      const project = await store.get(projectId);
      return project ? project.enabledPlugins : [];
    },
    createProject: async (input) => notify(await store.create(input)),
    updateProject: async (projectId, input) => notify(await store.update(projectId, input)),
    deleteProject: async (projectId, input) => notify(await store.delete(projectId, input)),
    addMember: async (projectId, input) => notify(await store.addMember(projectId, input)),
    removeMember: async (projectId, input) => notify(await store.removeMember(projectId, input)),
    enablePlugin: async (projectId, input) => notify(await store.enablePlugin(projectId, input)),
    disablePlugin: async (projectId, input) => notify(await store.disablePlugin(projectId, input)),
    subscribeChanges: (listener) => bus.subscribe(listener),
    subscribeProject: (projectId, listener) => bus.subscribeProject(projectId, listener),
    start: () => stream.start(),
    stop: () => {
      stream.stop();
      bus.clear();
    },
  };
}
