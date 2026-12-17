import { invokeBackend } from "../transports/nativeBackend";
import {
  registerProjectRolesPersistence,
  type ProjectRoleDefinition,
  type ProjectRoleSetup,
  type ProjectRolesPersistence,
  type ProjectRolesState,
  type RoleChange,
  type RoleJob,
} from "@/stores/roles/projectRoles";

export type DurableGlobalRoleDefaultsDocument = Readonly<{
  version: number;
  path: string;
  exists: boolean;
  revision: number;
  updatedAt?: number | null;
  roles: Readonly<Record<string, ProjectRoleSetup>>;
}>;

export type DurableProjectRolesDocument = Readonly<{
  version: number;
  projectId: string;
  path: string;
  exists: boolean;
  imported: boolean;
  definitionsMigrated?: boolean;
  revision: number;
  updatedAt?: number | null;
  baseSkills: readonly string[];
  definitions?: readonly ProjectRoleDefinition[];
  retiredRoleIds?: readonly string[];
  retiredDefinitions?: readonly ProjectRoleDefinition[];
  memberRoles?: Readonly<Record<string, string | null>>;
  roles: Readonly<Record<string, ProjectRoleSetup>>;
  jobs: readonly RoleJob[];
  changes: readonly RoleChange[];
  globalDefaults: Readonly<Record<string, ProjectRoleSetup>>;
}>;

export async function readGlobalRoleDefaults(): Promise<DurableGlobalRoleDefaultsDocument> {
  return invokeBackend<DurableGlobalRoleDefaultsDocument>("projects.global_role_defaults_read", {});
}

export async function saveGlobalRoleDefaults(
  roles: Readonly<Record<string, ProjectRoleSetup>>,
  expectedRevision?: number | null,
): Promise<DurableGlobalRoleDefaultsDocument> {
  return invokeBackend<DurableGlobalRoleDefaultsDocument>("projects.global_role_defaults_save", {
    roles,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
}

export async function readDurableProjectRoles(projectId: string): Promise<DurableProjectRolesDocument> {
  return invokeBackend<DurableProjectRolesDocument>("projects.project_roles_read", {
    projectId,
  });
}

export async function saveDurableProjectRoles(
  projectId: string,
  state: ProjectRolesState,
  expectedRevision?: number | null,
): Promise<DurableProjectRolesDocument> {
  return invokeBackend<DurableProjectRolesDocument>("projects.project_roles_save", {
    projectId,
    baseSkills: [...state.baseSkills],
    ...(state.definitions !== undefined ? { definitions: [...state.definitions] } : {}),
    ...(state.retiredRoleIds !== undefined ? { retiredRoleIds: [...state.retiredRoleIds] } : {}),
    ...(state.retiredDefinitions !== undefined
      ? { retiredDefinitions: [...state.retiredDefinitions] }
      : {}),
    ...(state.memberRoles !== undefined ? { memberRoles: { ...state.memberRoles } } : {}),
    roles: state.roles,
    jobs: [...state.jobs],
    changes: [...state.changes],
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
}

export async function importLegacyDurableProjectRoles(
  projectId: string,
  state: ProjectRolesState,
): Promise<DurableProjectRolesDocument> {
  return invokeBackend<DurableProjectRolesDocument>("projects.project_roles_import_legacy", {
    projectId,
    baseSkills: [...state.baseSkills],
    ...(state.definitions !== undefined ? { definitions: [...state.definitions] } : {}),
    ...(state.retiredRoleIds !== undefined ? { retiredRoleIds: [...state.retiredRoleIds] } : {}),
    ...(state.retiredDefinitions !== undefined
      ? { retiredDefinitions: [...state.retiredDefinitions] }
      : {}),
    ...(state.memberRoles !== undefined ? { memberRoles: { ...state.memberRoles } } : {}),
    roles: state.roles,
    jobs: [...state.jobs],
    changes: [...state.changes],
  });
}

export function createBackendProjectRolesPersistence(): ProjectRolesPersistence {
  return {
    read: readDurableProjectRoles,
    save: saveDurableProjectRoles,
    importLegacy: importLegacyDurableProjectRoles,
  };
}

export function installDurableProjectRolesPersistence(): () => void {
  return registerProjectRolesPersistence(createBackendProjectRolesPersistence());
}
