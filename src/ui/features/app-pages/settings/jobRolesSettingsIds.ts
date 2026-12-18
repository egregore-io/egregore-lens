/**
 * T-1768 (Unified Settings v9): job roles belong to each project. Settings >
 * Job roles is a project-scoped page; the global page it replaced
 * ("job-roles") redirects here.
 */
export const PROJECT_JOB_ROLES_PAGE = "project-job-roles";
export const PROJECT_JOB_ROLES_CONTRIBUTION = "core.project-job-roles";
export const JOB_ROLES_SECTION = "roles";

export const JOB_ROLES_ROWS = {
  library: "roles",
  add: "add-role",
  reset: "reset-defaults",
} as const;

/** Row id for one role: `role-<id>`. */
export function jobRoleRowId(roleId: string): string {
  return `role-${roleId}`;
}

/** The removed global Job roles page and the rows it declared. */
export const LEGACY_JOB_ROLES_PAGE = "job-roles";
export const LEGACY_JOB_ROLES_ROWS: Readonly<Record<string, string>> = {
  "job-roles": JOB_ROLES_ROWS.library,
  "new-role": JOB_ROLES_ROWS.add,
  "reset-defaults": JOB_ROLES_ROWS.reset,
};
