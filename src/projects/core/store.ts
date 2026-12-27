import {
  LensStoreError,
  WRITE_TRIES,
  giveWay,
  type LensBatchResult,
  type LensFilter,
  type LensStoreTransport,
  type LensWriteOp,
} from "@/threads/storage/transport";
import { encodeProjectOperation, type ProjectChangeKind } from "./events";
import {
  PROJECTS_SUBJECT,
  decodeMemberRow,
  decodePluginRow,
  decodeProjectRow,
  validateFolder,
  validateMemberInput,
  validateMutationId,
  validatePicture,
  validatePluginId,
  validateProjectId,
  validateProjectName,
  validateVersion,
  type AddMemberInput,
  type CreateProjectInput,
  type DeleteProjectInput,
  type DeleteProjectResult,
  type PluginToggleInput,
  type Project,
  type ProjectMember,
  type RemoveMemberInput,
  type UpdateProjectInput,
} from "./schema";

export interface ProjectStoreOptions {
  readonly transport: LensStoreTransport;
  readonly subject?: string;
  readonly now?: () => number;
  readonly idGenerator?: () => string;
  readonly onMutationStart?: (mutationId: string) => void;
}

export interface ProjectWriteOutcome<T> {
  readonly value: T;
  readonly kind: ProjectChangeKind;
  readonly projectId: string;
  readonly version: number | null;
  readonly seq: number;
  readonly revision: number;
  readonly mutationId: string;
  readonly committedAtMs: number;
  readonly mutated: boolean;
}

interface ProjectSnapshot {
  readonly projects: Project[];
  readonly revision: number;
  readonly seq: number;
  readonly bootEpoch: string;
}

interface SingleProjectSnapshot {
  readonly project: Project | null;
  readonly revision: number;
  readonly seq: number;
  readonly bootEpoch: string;
}

const READ_TRIES = 4;

function defaultId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `prj_${raw}`;
}

function defaultMutationId(): string {
  const raw =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `pmut_${raw}`;
}

function assertExpectedVersion(
  projectId: string,
  actualVersion: number,
  expectedVersion: number | undefined,
): void {
  if (expectedVersion === undefined) return;
  if (actualVersion !== expectedVersion) {
    throw new LensStoreError(
      "version_conflict",
      `Project '${projectId}' version conflict: expected ${expectedVersion}, actual ${actualVersion}`,
      { projectId, expectedVersion, actualVersion },
    );
  }
}

function assembleProject(
  base: ReturnType<typeof decodeProjectRow>,
  members: ProjectMember[],
  enabledPlugins: string[],
): Project {
  members.sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id));
  enabledPlugins.sort((a, b) => a.localeCompare(b));
  return {
    id: base.id,
    name: base.name,
    picture: base.picture,
    folder: base.folder,
    members,
    enabledPlugins,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
    version: base.version,
  };
}

export class ProjectStore {
  private readonly transport: LensStoreTransport;
  private readonly subject: string;
  private readonly now: () => number;
  private readonly idGenerator: () => string;
  private readonly onMutationStart?: (mutationId: string) => void;

  constructor(options: ProjectStoreOptions) {
    this.transport = options.transport;
    this.subject = options.subject ?? PROJECTS_SUBJECT;
    this.now = options.now ?? (() => Date.now());
    this.idGenerator = options.idGenerator ?? defaultId;
    this.onMutationStart = options.onMutationStart;
  }

  private async readAllSnapshot(): Promise<ProjectSnapshot> {
    for (let attempt = 0; attempt < READ_TRIES; attempt++) {
      const [projectsPage, membersPage, pluginsPage] = await Promise.all([
        this.transport.read({
          subject: this.subject,
          table: "projects",
          orderBy: [{ col: "created_at", dir: "asc" }, { col: "id", dir: "asc" }],
          limit: 2000,
        }),
        this.transport.read({
          subject: this.subject,
          table: "project_members",
          limit: 2000,
        }),
        this.transport.read({
          subject: this.subject,
          table: "project_plugins",
          limit: 2000,
        }),
      ]);

      const consistent =
        projectsPage.seq === membersPage.seq &&
        projectsPage.seq === pluginsPage.seq &&
        projectsPage.bootEpoch === membersPage.bootEpoch &&
        projectsPage.bootEpoch === pluginsPage.bootEpoch;
      if (!consistent) continue;

      const membersByProject = new Map<string, ProjectMember[]>();
      for (const row of membersPage.rows) {
        const decoded = decodeMemberRow(row);
        const list = membersByProject.get(decoded.projectId) ?? [];
        list.push({
          id: decoded.id,
          kind: decoded.kind,
          role: decoded.role,
          addedAt: decoded.addedAt,
        });
        membersByProject.set(decoded.projectId, list);
      }

      const pluginsByProject = new Map<string, string[]>();
      for (const row of pluginsPage.rows) {
        const decoded = decodePluginRow(row);
        const list = pluginsByProject.get(decoded.projectId) ?? [];
        list.push(decoded.pluginId);
        pluginsByProject.set(decoded.projectId, list);
      }

      const projects = projectsPage.rows.map((row) => {
        const base = decodeProjectRow(row);
        return assembleProject(
          base,
          membersByProject.get(base.id) ?? [],
          pluginsByProject.get(base.id) ?? [],
        );
      });

      return {
        projects,
        revision: projectsPage.revision,
        seq: projectsPage.seq,
        bootEpoch: projectsPage.bootEpoch,
      };
    }
    throw new LensStoreError("conflict", "Project storage changed during read; retry");
  }

  private async readOneSnapshot(projectId: string): Promise<SingleProjectSnapshot> {
    const idFilter: readonly LensFilter[] = [{ col: "id", op: "eq", value: projectId }];
    const fkFilter: readonly LensFilter[] = [{ col: "project_id", op: "eq", value: projectId }];

    for (let attempt = 0; attempt < READ_TRIES; attempt++) {
      const [projectPage, membersPage, pluginsPage] = await Promise.all([
        this.transport.read({
          subject: this.subject,
          table: "projects",
          filter: idFilter,
          limit: 1,
        }),
        this.transport.read({
          subject: this.subject,
          table: "project_members",
          filter: fkFilter,
          limit: 2000,
        }),
        this.transport.read({
          subject: this.subject,
          table: "project_plugins",
          filter: fkFilter,
          limit: 2000,
        }),
      ]);

      const consistent =
        projectPage.seq === membersPage.seq &&
        projectPage.seq === pluginsPage.seq &&
        projectPage.bootEpoch === membersPage.bootEpoch &&
        projectPage.bootEpoch === pluginsPage.bootEpoch;
      if (!consistent) continue;

      if (projectPage.rows.length === 0) {
        return {
          project: null,
          revision: projectPage.revision,
          seq: projectPage.seq,
          bootEpoch: projectPage.bootEpoch,
        };
      }

      const base = decodeProjectRow(projectPage.rows[0]);
      const members = membersPage.rows.map((row) => {
        const decoded = decodeMemberRow(row);
        return {
          id: decoded.id,
          kind: decoded.kind,
          role: decoded.role,
          addedAt: decoded.addedAt,
        };
      });
      const plugins = pluginsPage.rows.map((row) => decodePluginRow(row).pluginId);

      return {
        project: assembleProject(base, members, plugins),
        revision: projectPage.revision,
        seq: projectPage.seq,
        bootEpoch: projectPage.bootEpoch,
      };
    }
    throw new LensStoreError("conflict", "Project storage changed during read; retry");
  }

  async list(): Promise<Project[]> {
    const snapshot = await this.readAllSnapshot();
    return snapshot.projects;
  }

  async get(projectId: string): Promise<Project | null> {
    const id = validateProjectId(projectId);
    const snapshot = await this.readOneSnapshot(id);
    return snapshot.project;
  }

  private async checkExistingReceipt(
    mutationId: string | undefined,
  ): Promise<{ seq: number; revision: number; committedAtMs: number } | null> {
    if (!mutationId) return null;
    const result = await this.transport.receipt(mutationId);
    if (!result.found) return null;
    return {
      seq: result.receipt.seq,
      revision: result.receipt.revision,
      committedAtMs: result.receipt.committedAtMs,
    };
  }

  private async commitWithRetry<T>(args: {
    projectId: string;
    kind: ProjectChangeKind;
    explicitMutationId: string | undefined;
    prepare: () => Promise<
      | {
          readonly skip: true;
          readonly value: T;
          readonly version: number | null;
          readonly seq: number;
          readonly revision: number;
        }
      | {
          readonly skip: false;
          readonly expectedRevision: number;
          readonly operations: readonly LensWriteOp[];
          readonly value: T;
          readonly version: number | null;
        }
    >;
    recoverAfterReceipt: (receipt: {
      seq: number;
      revision: number;
      committedAtMs: number;
    }) => Promise<{ value: T; version: number | null }>;
  }): Promise<ProjectWriteOutcome<T>> {
    const mutationId =
      args.explicitMutationId !== undefined
        ? validateMutationId(args.explicitMutationId)
        : defaultMutationId();

    // Idempotent fast-path when caller supplied a mutationId that already committed.
    const prior = await this.checkExistingReceipt(args.explicitMutationId);
    if (prior) {
      const recovered = await args.recoverAfterReceipt(prior);
      return {
        value: recovered.value,
        kind: args.kind,
        projectId: args.projectId,
        version: recovered.version,
        seq: prior.seq,
        revision: prior.revision,
        mutationId,
        committedAtMs: prior.committedAtMs,
        mutated: false,
      };
    }

    for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
      const plan = await args.prepare();
      if (plan.skip) {
        return {
          value: plan.value,
          kind: args.kind,
          projectId: args.projectId,
          version: plan.version,
          seq: plan.seq,
          revision: plan.revision,
          mutationId,
          committedAtMs: this.now(),
          mutated: false,
        };
      }

      let result: LensBatchResult;
      this.onMutationStart?.(mutationId);
      try {
        result = await this.transport.batch({
          subject: this.subject,
          mutationId,
          expectedRevision: plan.expectedRevision,
          operation: encodeProjectOperation(args.kind, args.projectId),
          operations: plan.operations,
        });
      } catch (error) {
        if (error instanceof LensStoreError && error.kind === "stale_revision") {
          const committed = await this.checkExistingReceipt(mutationId);
          if (committed) {
            const recovered = await args.recoverAfterReceipt(committed);
            return {
              value: recovered.value,
              kind: args.kind,
              projectId: args.projectId,
              version: recovered.version,
              seq: committed.seq,
              revision: committed.revision,
              mutationId,
              committedAtMs: committed.committedAtMs,
              mutated: false,
            };
          }
          if (attempt + 1 < WRITE_TRIES) {
            await giveWay(attempt);
            continue;
          }
        }
        if (error instanceof LensStoreError && error.kind === "conflict") {
          const committed = await this.checkExistingReceipt(mutationId);
          if (committed) {
            const recovered = await args.recoverAfterReceipt(committed);
            return {
              value: recovered.value,
              kind: args.kind,
              projectId: args.projectId,
              version: recovered.version,
              seq: committed.seq,
              revision: committed.revision,
              mutationId,
              committedAtMs: committed.committedAtMs,
              mutated: false,
            };
          }
        }
        throw error;
      }

      return {
        value: plan.value,
        kind: args.kind,
        projectId: args.projectId,
        version: plan.version,
        seq: result.seq,
        revision: result.revision,
        mutationId: result.mutationId,
        committedAtMs: result.committedAtMs,
        mutated: true,
      };
    }

    throw new LensStoreError(
      "conflict",
      `Failed to commit project '${args.projectId}' after ${WRITE_TRIES} attempts`,
      { projectId: args.projectId },
    );
  }

  async create(input: CreateProjectInput): Promise<ProjectWriteOutcome<Project>> {
    const projectId = input.id !== undefined ? validateProjectId(input.id) : this.idGenerator();
    const name = validateProjectName(input.name);
    const picture = validatePicture(input.picture);
    const folder = validateFolder(input.folder);

    const uniqueMembers = new Map<string, ReturnType<typeof validateMemberInput>>();
    for (const raw of input.members ?? []) {
      const validated = validateMemberInput(raw);
      uniqueMembers.set(validated.id, validated);
    }

    const uniquePlugins = new Set<string>();
    for (const raw of input.enabledPlugins ?? []) {
      uniquePlugins.add(validatePluginId(raw));
    }

    return this.commitWithRetry<Project>({
      projectId,
      kind: "created",
      explicitMutationId: input.mutationId,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(projectId);
        if (snapshot.project) {
          throw new LensStoreError(
            "already_exists",
            `Project '${projectId}' already exists`,
            { projectId },
          );
        }

        const timestamp = this.now();
        const operations: LensWriteOp[] = [
          {
            table: "projects",
            op: "insert",
            row: {
              id: projectId,
              name,
              picture,
              folder,
              version: 1,
              created_at: timestamp,
              updated_at: timestamp,
            },
            expectChanges: { min: 1, max: 1 },
          },
        ];

        const members: ProjectMember[] = [...uniqueMembers.values()].map((member) => ({
          ...member,
          addedAt: timestamp,
        }));
        if (members.length > 0) {
          operations.push({
            table: "project_members",
            op: "insert",
            rows: members.map((member) => ({
              project_id: projectId,
              member_id: member.id,
              kind: member.kind,
              role: member.role,
              added_at: member.addedAt,
            })),
            expectChanges: { min: members.length, max: members.length },
          });
        }

        const plugins = [...uniquePlugins];
        if (plugins.length > 0) {
          operations.push({
            table: "project_plugins",
            op: "insert",
            rows: plugins.map((pluginId) => ({
              project_id: projectId,
              plugin_id: pluginId,
              enabled_at: timestamp,
            })),
            expectChanges: { min: plugins.length, max: plugins.length },
          });
        }

        const created = assembleProject(
          {
            id: projectId,
            name,
            picture,
            folder,
            version: 1,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          members,
          plugins,
        );

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations,
          value: created,
          version: 1,
        };
      },
      recoverAfterReceipt: async () => {
        const current = await this.get(projectId);
        if (!current) {
          throw new LensStoreError("not_found", `Project '${projectId}' no longer exists`, {
            projectId,
          });
        }
        return { value: current, version: current.version };
      },
    });
  }

  async update(
    projectId: string,
    input: UpdateProjectInput,
  ): Promise<ProjectWriteOutcome<Project>> {
    const id = validateProjectId(projectId);
    const expectedVersion = validateVersion(input.expectedVersion);

    const hasName = input.name !== undefined;
    const hasPicture = input.picture !== undefined;
    const hasFolder = input.folder !== undefined;
    if (!hasName && !hasPicture && !hasFolder) {
      throw new LensStoreError("invalid_params", "Update must specify at least one field");
    }

    const nextName = hasName ? validateProjectName(input.name) : undefined;
    const nextPicture = hasPicture ? validatePicture(input.picture) : undefined;
    const nextFolder = hasFolder ? validateFolder(input.folder) : undefined;

    return this.commitWithRetry<Project>({
      projectId: id,
      kind: "updated",
      explicitMutationId: input.mutationId,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(id);
        if (!snapshot.project) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        assertExpectedVersion(id, snapshot.project.version, expectedVersion);

        const nextVersion = snapshot.project.version + 1;
        const timestamp = this.now();
        const set: Record<string, unknown> = {
          version: nextVersion,
          updated_at: timestamp,
        };
        if (nextName !== undefined) set.name = nextName;
        if (nextPicture !== undefined) set.picture = nextPicture;
        if (nextFolder !== undefined) set.folder = nextFolder;

        const updated: Project = {
          ...snapshot.project,
          name: nextName ?? snapshot.project.name,
          picture: nextPicture !== undefined ? nextPicture : snapshot.project.picture,
          folder: nextFolder !== undefined ? nextFolder : snapshot.project.folder,
          updatedAt: timestamp,
          version: nextVersion,
        };

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations: [
            {
              table: "projects",
              op: "update",
              set,
              filter: [
                { col: "id", op: "eq", value: id },
                { col: "version", op: "eq", value: snapshot.project.version },
              ],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          value: updated,
          version: nextVersion,
        };
      },
      recoverAfterReceipt: async () => {
        const current = await this.get(id);
        if (!current) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        return { value: current, version: current.version };
      },
    });
  }

  async delete(
    projectId: string,
    input: DeleteProjectInput = {},
  ): Promise<ProjectWriteOutcome<DeleteProjectResult>> {
    const id = validateProjectId(projectId);
    const expectedVersion =
      input.expectedVersion !== undefined ? validateVersion(input.expectedVersion) : undefined;
    const resolvedMutationId =
      input.mutationId !== undefined ? validateMutationId(input.mutationId) : defaultMutationId();

    return this.commitWithRetry<DeleteProjectResult>({
      projectId: id,
      kind: "deleted",
      explicitMutationId: input.mutationId !== undefined ? resolvedMutationId : undefined,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(id);
        if (!snapshot.project) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        assertExpectedVersion(id, snapshot.project.version, expectedVersion);

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations: [
            {
              table: "project_members",
              op: "delete",
              filter: [{ col: "project_id", op: "eq", value: id }],
            },
            {
              table: "project_plugins",
              op: "delete",
              filter: [{ col: "project_id", op: "eq", value: id }],
            },
            {
              table: "projects",
              op: "delete",
              filter: [
                { col: "id", op: "eq", value: id },
                { col: "version", op: "eq", value: snapshot.project.version },
              ],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          value: { deleted: true, projectId: id, mutationId: resolvedMutationId },
          version: null,
        };
      },
      recoverAfterReceipt: async () => ({
        value: { deleted: true, projectId: id, mutationId: resolvedMutationId },
        version: null,
      }),
    });
  }

  async addMember(
    projectId: string,
    input: AddMemberInput,
  ): Promise<ProjectWriteOutcome<Project>> {
    const id = validateProjectId(projectId);
    const member = validateMemberInput(input);
    const expectedVersion =
      input.expectedVersion !== undefined ? validateVersion(input.expectedVersion) : undefined;

    return this.commitWithRetry<Project>({
      projectId: id,
      kind: "member_added",
      explicitMutationId: input.mutationId,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(id);
        if (!snapshot.project) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        assertExpectedVersion(id, snapshot.project.version, expectedVersion);

        const existing = snapshot.project.members.find((m) => m.id === member.id);
        if (existing && existing.kind === member.kind && existing.role === member.role) {
          return {
            skip: true,
            value: snapshot.project,
            version: snapshot.project.version,
            seq: snapshot.seq,
            revision: snapshot.revision,
          };
        }

        const timestamp = this.now();
        const addedAt = existing?.addedAt ?? timestamp;
        const nextVersion = snapshot.project.version + 1;

        const nextMembers = [
          ...snapshot.project.members.filter((m) => m.id !== member.id),
          { id: member.id, kind: member.kind, role: member.role, addedAt },
        ];
        const nextProject = assembleProject(
          {
            id: snapshot.project.id,
            name: snapshot.project.name,
            picture: snapshot.project.picture,
            folder: snapshot.project.folder,
            version: nextVersion,
            createdAt: snapshot.project.createdAt,
            updatedAt: timestamp,
          },
          nextMembers,
          [...snapshot.project.enabledPlugins],
        );

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations: [
            {
              table: "project_members",
              op: "upsert",
              conflictColumns: ["project_id", "member_id"],
              row: {
                project_id: id,
                member_id: member.id,
                kind: member.kind,
                role: member.role,
                added_at: addedAt,
              },
              expectChanges: { min: 1, max: 1 },
            },
            {
              table: "projects",
              op: "update",
              set: { version: nextVersion, updated_at: timestamp },
              filter: [
                { col: "id", op: "eq", value: id },
                { col: "version", op: "eq", value: snapshot.project.version },
              ],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          value: nextProject,
          version: nextVersion,
        };
      },
      recoverAfterReceipt: async () => {
        const current = await this.get(id);
        if (!current) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        return { value: current, version: current.version };
      },
    });
  }

  async removeMember(
    projectId: string,
    input: RemoveMemberInput,
  ): Promise<ProjectWriteOutcome<Project>> {
    const id = validateProjectId(projectId);
    if (typeof input.memberId !== "string" || !input.memberId.trim()) {
      throw new LensStoreError("invalid_params", "memberId must be a non-empty string");
    }
    const memberId = input.memberId.trim();
    const expectedVersion =
      input.expectedVersion !== undefined ? validateVersion(input.expectedVersion) : undefined;

    return this.commitWithRetry<Project>({
      projectId: id,
      kind: "member_removed",
      explicitMutationId: input.mutationId,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(id);
        if (!snapshot.project) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        assertExpectedVersion(id, snapshot.project.version, expectedVersion);

        const exists = snapshot.project.members.some((m) => m.id === memberId);
        if (!exists) {
          throw new LensStoreError(
            "not_found",
            `Member '${memberId}' is not in project '${id}'`,
            { projectId: id, memberId },
          );
        }

        const timestamp = this.now();
        const nextVersion = snapshot.project.version + 1;
        const nextMembers = snapshot.project.members.filter((m) => m.id !== memberId);
        const nextProject = assembleProject(
          {
            id: snapshot.project.id,
            name: snapshot.project.name,
            picture: snapshot.project.picture,
            folder: snapshot.project.folder,
            version: nextVersion,
            createdAt: snapshot.project.createdAt,
            updatedAt: timestamp,
          },
          [...nextMembers],
          [...snapshot.project.enabledPlugins],
        );

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations: [
            {
              table: "project_members",
              op: "delete",
              filter: [
                { col: "project_id", op: "eq", value: id },
                { col: "member_id", op: "eq", value: memberId },
              ],
              expectChanges: { min: 1, max: 1 },
            },
            {
              table: "projects",
              op: "update",
              set: { version: nextVersion, updated_at: timestamp },
              filter: [
                { col: "id", op: "eq", value: id },
                { col: "version", op: "eq", value: snapshot.project.version },
              ],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          value: nextProject,
          version: nextVersion,
        };
      },
      recoverAfterReceipt: async () => {
        const current = await this.get(id);
        if (!current) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        return { value: current, version: current.version };
      },
    });
  }

  async enablePlugin(
    projectId: string,
    input: PluginToggleInput,
  ): Promise<ProjectWriteOutcome<Project>> {
    const id = validateProjectId(projectId);
    const pluginId = validatePluginId(input.pluginId);
    const expectedVersion =
      input.expectedVersion !== undefined ? validateVersion(input.expectedVersion) : undefined;

    return this.commitWithRetry<Project>({
      projectId: id,
      kind: "plugin_enabled",
      explicitMutationId: input.mutationId,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(id);
        if (!snapshot.project) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        assertExpectedVersion(id, snapshot.project.version, expectedVersion);

        if (snapshot.project.enabledPlugins.includes(pluginId)) {
          return {
            skip: true,
            value: snapshot.project,
            version: snapshot.project.version,
            seq: snapshot.seq,
            revision: snapshot.revision,
          };
        }

        const timestamp = this.now();
        const nextVersion = snapshot.project.version + 1;
        const nextProject = assembleProject(
          {
            id: snapshot.project.id,
            name: snapshot.project.name,
            picture: snapshot.project.picture,
            folder: snapshot.project.folder,
            version: nextVersion,
            createdAt: snapshot.project.createdAt,
            updatedAt: timestamp,
          },
          [...snapshot.project.members],
          [...snapshot.project.enabledPlugins, pluginId],
        );

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations: [
            {
              table: "project_plugins",
              op: "upsert",
              conflictColumns: ["project_id", "plugin_id"],
              row: {
                project_id: id,
                plugin_id: pluginId,
                enabled_at: timestamp,
              },
              expectChanges: { min: 1, max: 1 },
            },
            {
              table: "projects",
              op: "update",
              set: { version: nextVersion, updated_at: timestamp },
              filter: [
                { col: "id", op: "eq", value: id },
                { col: "version", op: "eq", value: snapshot.project.version },
              ],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          value: nextProject,
          version: nextVersion,
        };
      },
      recoverAfterReceipt: async () => {
        const current = await this.get(id);
        if (!current) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        return { value: current, version: current.version };
      },
    });
  }

  async disablePlugin(
    projectId: string,
    input: PluginToggleInput,
  ): Promise<ProjectWriteOutcome<Project>> {
    const id = validateProjectId(projectId);
    const pluginId = validatePluginId(input.pluginId);
    const expectedVersion =
      input.expectedVersion !== undefined ? validateVersion(input.expectedVersion) : undefined;

    return this.commitWithRetry<Project>({
      projectId: id,
      kind: "plugin_disabled",
      explicitMutationId: input.mutationId,
      prepare: async () => {
        const snapshot = await this.readOneSnapshot(id);
        if (!snapshot.project) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        assertExpectedVersion(id, snapshot.project.version, expectedVersion);

        if (!snapshot.project.enabledPlugins.includes(pluginId)) {
          return {
            skip: true,
            value: snapshot.project,
            version: snapshot.project.version,
            seq: snapshot.seq,
            revision: snapshot.revision,
          };
        }

        const timestamp = this.now();
        const nextVersion = snapshot.project.version + 1;
        const nextProject = assembleProject(
          {
            id: snapshot.project.id,
            name: snapshot.project.name,
            picture: snapshot.project.picture,
            folder: snapshot.project.folder,
            version: nextVersion,
            createdAt: snapshot.project.createdAt,
            updatedAt: timestamp,
          },
          [...snapshot.project.members],
          snapshot.project.enabledPlugins.filter((p) => p !== pluginId),
        );

        return {
          skip: false,
          expectedRevision: snapshot.revision,
          operations: [
            {
              table: "project_plugins",
              op: "delete",
              filter: [
                { col: "project_id", op: "eq", value: id },
                { col: "plugin_id", op: "eq", value: pluginId },
              ],
              expectChanges: { min: 1, max: 1 },
            },
            {
              table: "projects",
              op: "update",
              set: { version: nextVersion, updated_at: timestamp },
              filter: [
                { col: "id", op: "eq", value: id },
                { col: "version", op: "eq", value: snapshot.project.version },
              ],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          value: nextProject,
          version: nextVersion,
        };
      },
      recoverAfterReceipt: async () => {
        const current = await this.get(id);
        if (!current) {
          throw new LensStoreError("not_found", `Project '${id}' not found`, { projectId: id });
        }
        return { value: current, version: current.version };
      },
    });
  }
}

export function createProjectStore(options: ProjectStoreOptions): ProjectStore {
  return new ProjectStore(options);
}
