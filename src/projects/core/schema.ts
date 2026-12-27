import { LensStoreError, type LensRow } from "@/threads/storage/transport";

export const PROJECTS_SUBJECT = "projects.core";
export const PROJECTS_SCHEMA_SUBJECT = "projects.schema";
export const PROJECTS_SCHEMA_MUTATION_ID = "projects.schema.v1";

export const projectTables = [
  {
    name: "projects",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "name", type: "TEXT", notNull: true },
      { name: "picture", type: "TEXT" },
      { name: "folder", type: "TEXT" },
      { name: "version", type: "INTEGER", notNull: true },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: "project_members",
    columns: [
      { name: "project_id", type: "TEXT", notNull: true },
      { name: "member_id", type: "TEXT", notNull: true },
      { name: "kind", type: "TEXT", notNull: true },
      { name: "role", type: "TEXT", notNull: true },
      { name: "added_at", type: "INTEGER", notNull: true },
    ],
    unique: [["project_id", "member_id"]],
  },
  {
    name: "project_plugins",
    columns: [
      { name: "project_id", type: "TEXT", notNull: true },
      { name: "plugin_id", type: "TEXT", notNull: true },
      { name: "enabled_at", type: "INTEGER", notNull: true },
    ],
    unique: [["project_id", "plugin_id"]],
  },
] as const;

export type ProjectMemberKind = "agent" | "person";

export interface ProjectMember {
  readonly id: string;
  readonly kind: ProjectMemberKind;
  readonly role: string;
  readonly addedAt: number;
}

export interface ProjectMemberInput {
  readonly id: string;
  readonly kind: ProjectMemberKind;
  readonly role: string;
}

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly picture: string | null;
  readonly folder: string | null;
  readonly members: readonly ProjectMember[];
  readonly enabledPlugins: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface CreateProjectInput {
  readonly id?: string;
  readonly name: string;
  readonly picture?: string | null;
  readonly folder?: string | null;
  readonly members?: readonly ProjectMemberInput[];
  readonly enabledPlugins?: readonly string[];
  readonly mutationId?: string;
}

export interface UpdateProjectInput {
  readonly expectedVersion: number;
  readonly name?: string;
  readonly picture?: string | null;
  readonly folder?: string | null;
  readonly mutationId?: string;
}

export interface DeleteProjectInput {
  readonly expectedVersion?: number;
  readonly mutationId?: string;
}

export interface AddMemberInput {
  readonly id: string;
  readonly kind: ProjectMemberKind;
  readonly role: string;
  readonly expectedVersion?: number;
  readonly mutationId?: string;
}

export interface RemoveMemberInput {
  readonly memberId: string;
  readonly expectedVersion?: number;
  readonly mutationId?: string;
}

export interface PluginToggleInput {
  readonly pluginId: string;
  readonly expectedVersion?: number;
  readonly mutationId?: string;
}

export interface DeleteProjectResult {
  readonly deleted: boolean;
  readonly projectId: string;
  readonly mutationId: string;
}

const CONTROL_CHARS = /[\p{Cc}\p{Cs}]/u;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/;

function invalidParam(message: string): never {
  throw new LensStoreError("invalid_params", message);
}

function invalidResponse(message: string): never {
  throw new LensStoreError("invalid_response", message);
}

export function validateProjectId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    invalidParam("Project id must be 1-128 safe identifier characters");
  }
  return value;
}

export function validateProjectName(value: unknown): string {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
    invalidParam("Project name must be a valid string");
  }
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > 200) {
    invalidParam("Project name must be 1-200 characters");
  }
  return trimmed;
}

export function validatePicture(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
    invalidParam("Project picture must be a string or null");
  }
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > 2048) {
    invalidParam("Project picture must be 1-2048 characters when provided");
  }
  return trimmed;
}

export function validateFolder(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
    invalidParam("Project folder must be a string or null");
  }
  const trimmed = value.trim();
  if (!trimmed || Array.from(trimmed).length > 4096) {
    invalidParam("Project folder must be 1-4096 characters when provided");
  }
  return trimmed;
}

export function validateVersion(value: unknown, field = "expectedVersion"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalidParam(`${field} must be a positive integer`);
  }
  return value;
}

export function validateMutationId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    value === "." ||
    value === ".." ||
    new TextEncoder().encode(value).length > 256
  ) {
    invalidParam("mutationId must be a non-empty string up to 256 bytes");
  }
  return value;
}

export function validateMemberInput(value: unknown): ProjectMemberInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalidParam("Project member must be an object");
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || CONTROL_CHARS.test(raw.id)) {
    invalidParam("Member id must be a valid string");
  }
  const id = raw.id.trim();
  if (!id || id.length > 256) {
    invalidParam("Member id must be 1-256 characters");
  }
  if (raw.kind !== "agent" && raw.kind !== "person") {
    invalidParam("Member kind must be 'agent' or 'person'");
  }
  if (typeof raw.role !== "string" || CONTROL_CHARS.test(raw.role)) {
    invalidParam("Member role must be a valid string");
  }
  const role = raw.role.trim();
  if (!role || Array.from(role).length > 128) {
    invalidParam("Member role must be 1-128 characters");
  }
  return { id, kind: raw.kind, role };
}

export function validatePluginId(value: unknown): string {
  if (typeof value !== "string" || !PLUGIN_ID_PATTERN.test(value)) {
    invalidParam("Plugin id must be 1-256 valid identifier characters");
  }
  return value;
}

function safeTimestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    invalidResponse(`Invalid ${label} in project storage`);
  }
  return value;
}

export interface DecodedProjectRow {
  readonly id: string;
  readonly name: string;
  readonly picture: string | null;
  readonly folder: string | null;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function decodeProjectRow(row: LensRow): DecodedProjectRow {
  if (typeof row.id !== "string" || !row.id) invalidResponse("Invalid project row id");
  if (typeof row.name !== "string" || !row.name) invalidResponse("Invalid project row name");
  if (row.picture !== null && row.picture !== undefined && typeof row.picture !== "string") {
    invalidResponse("Invalid project row picture");
  }
  if (row.folder !== null && row.folder !== undefined && typeof row.folder !== "string") {
    invalidResponse("Invalid project row folder");
  }
  if (typeof row.version !== "number" || !Number.isSafeInteger(row.version) || row.version < 1) {
    invalidResponse("Invalid project row version");
  }
  return {
    id: row.id,
    name: row.name,
    picture: (row.picture as string | null | undefined) ?? null,
    folder: (row.folder as string | null | undefined) ?? null,
    version: row.version,
    createdAt: safeTimestamp(row.created_at, "created_at"),
    updatedAt: safeTimestamp(row.updated_at, "updated_at"),
  };
}

export interface DecodedMemberRow extends ProjectMember {
  readonly projectId: string;
}

export function decodeMemberRow(row: LensRow): DecodedMemberRow {
  if (typeof row.project_id !== "string" || !row.project_id) {
    invalidResponse("Invalid project member project_id");
  }
  if (typeof row.member_id !== "string" || !row.member_id) {
    invalidResponse("Invalid project member member_id");
  }
  if (row.kind !== "agent" && row.kind !== "person") {
    invalidResponse("Invalid project member kind");
  }
  if (typeof row.role !== "string" || !row.role) {
    invalidResponse("Invalid project member role");
  }
  return {
    projectId: row.project_id,
    id: row.member_id,
    kind: row.kind,
    role: row.role,
    addedAt: safeTimestamp(row.added_at, "added_at"),
  };
}

export interface DecodedPluginRow {
  readonly projectId: string;
  readonly pluginId: string;
  readonly enabledAt: number;
}

export function decodePluginRow(row: LensRow): DecodedPluginRow {
  if (typeof row.project_id !== "string" || !row.project_id) {
    invalidResponse("Invalid project plugin project_id");
  }
  if (typeof row.plugin_id !== "string" || !row.plugin_id) {
    invalidResponse("Invalid project plugin plugin_id");
  }
  return {
    projectId: row.project_id,
    pluginId: row.plugin_id,
    enabledAt: safeTimestamp(row.enabled_at, "enabled_at"),
  };
}
