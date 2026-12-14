// Nerve Center pages (iteration 6, T-808): search inside one project's pages
// (C-029), sections (C-038), templates (C-039), create a page (C-040), Mark read
// (C-043), the guarded write's refusal (C-048) and decision backlinks (C-075).
//
// The Python side refuses with `[lens:<code> key=value…] message`; every call
// here turns that into a typed ProjectPageRefusedError.
import { invokeBackend } from "../transports/nativeBackend";
import { withProjectPageRefusals } from "../projectPages";
import type { ProjectDocSummary } from "./tauriDomains";

export {
  PROJECT_PAGE_REFUSALS,
  ProjectPageRefusedError,
  projectPageReadState,
  projectPageRefusalOf,
  withProjectPageRefusals,
  type ProjectPageRefusalCode,
} from "../projectPages";

// ----- Search (C-029) --------------------------------------------------------

export type ProjectDocsSearchHit = Readonly<{
  project_id: string;
  kind: string;
  slug: string;
  title: string;
  path: string;
  section: string | null;
  sha256?: string | null;
  /** "title" when the title matched, else "body". */
  match: "title" | "body";
  /** One line around the first match (at most 160 characters). */
  snippet: string;
  /** 1-based line of the first body match; null for a title match. */
  line: number | null;
  updated_at: number;
}>;

export type ProjectDocsSearchResult = Readonly<{
  project_id: string;
  query: string;
  results: readonly ProjectDocsSearchHit[];
  /** True when a cap (results, files or bytes) stopped the scan early. */
  truncated: boolean;
}>;

/** Search one project's pages (title and body). Not the cross-Nexus search (T-327).
 *  An empty query is refused with `empty_query`; the caller should not send one. */
export function searchProjectDocs(
  project_id: string,
  query: string,
  options: { limit?: number } = {},
): Promise<ProjectDocsSearchResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectDocsSearchResult>("projects.project_docs_search", {
      project_id,
      query,
      limit: options.limit ?? 20,
    }),
  );
}

// ----- Sections (C-038) ------------------------------------------------------

export type ProjectSection = Readonly<{
  id: string;
  label: string;
  /** The folder new pages go to: "plans", "docs" or "reports". */
  kind: string;
  /** The template "New" uses, or null for a blank page. */
  template: string | null;
  icon: string | null;
  hidden: boolean;
  /** "seeded" for the six every project starts with. */
  source: "seeded" | "project";
  /** Who made it: "Lens" for the seeded ones. */
  created_by: string;
  created_at: number;
  page_count: number;
}>;

export type ProjectSectionsResult = Readonly<{
  project_id: string;
  /** The project's sections.json. */
  path: string;
  sections: readonly ProjectSection[];
}>;

export function readProjectSections(project_id: string): Promise<ProjectSectionsResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectSectionsResult>("projects.project_sections_read", { project_id }),
  );
}

export type ProjectSectionAddInput = Readonly<{
  label: string;
  template?: string | null;
  icon?: string | null;
  createdBy?: string | null;
}>;

/** Adds a section at the end; refused with `section_exists`, `invalid_section` or `unknown_template`. */
export function addProjectSection(
  project_id: string,
  input: ProjectSectionAddInput,
): Promise<ProjectSectionsResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectSectionsResult>("projects.project_section_add", {
      project_id,
      label: input.label,
      template: input.template ?? null,
      icon: input.icon ?? null,
      created_by: input.createdBy ?? null,
    }),
  );
}

export type ProjectSectionUpdateInput = Readonly<{
  label?: string;
  hidden?: boolean;
  /** A template id, or null for a blank page. Leave out to keep it. */
  template?: string | null;
  icon?: string;
}>;

/** Renames, hides or shows a section, or changes its template. */
export function updateProjectSection(
  project_id: string,
  section_id: string,
  input: ProjectSectionUpdateInput,
): Promise<ProjectSectionsResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectSectionsResult>("projects.project_section_update", {
      project_id,
      section_id,
      label: input.label ?? null,
      hidden: input.hidden ?? null,
      template: input.template ?? null,
      clear_template: input.template === null,
      icon: input.icon ?? null,
    }),
  );
}

// ----- Templates (C-039) -----------------------------------------------------

export type ProjectPageTemplate = Readonly<{
  id: string;
  label: string;
  description: string;
  icon: string | null;
  /** The section the template is for, from its header. */
  section: string | null;
  approved?: boolean;
  sha256?: string;
  created_by?: string | null;
  pending_content?: string | null;
  approved_content?: string | null;
  plugins: readonly string[];
  /** "built_in" ships with Lens; "project" is in the project's templates folder. */
  source: "built_in" | "project";
  path: string;
}>;

export type ProjectPageTemplatesResult = Readonly<{
  project_id: string;
  templates: readonly ProjectPageTemplate[];
}>;

export function reviewProjectPageTemplate(project_id: string, template: string, sha256: string) {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectPageTemplatesResult>("projects.project_page_template_review", { project_id, template, sha256, confirmed: true }),
  );
}

export function listProjectPageTemplates(project_id: string): Promise<ProjectPageTemplatesResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectPageTemplatesResult>("projects.project_page_templates", { project_id }),
  );
}

// ----- Create a page (C-040) -------------------------------------------------

export type ProjectPageCreateInput = Readonly<{
  projectId: string;
  section: string;
  title: string;
  /** Leave out for the section's template; "" for a blank page. */
  template?: string;
  createdBy?: string | null;
  sessionId?: string | null;
  profileId?: string | null;
  /** Starter values for the template's placeholders, e.g. `ticket` and
   *  `bottom_line` for a brief (C-041). Empty values are left out. */
  fields?: Readonly<Record<string, string>> | null;
}>;

export type ProjectPageCreateResult = Readonly<{
  project_id: string;
  section: string;
  template: string | null;
  page: ProjectDocSummary;
}>;

/** Writes the template into the section under a free name and returns the saved page.
 *  Refused with `unknown_section`, `unknown_template`, `empty_title`, `bad_field` or `destination_refused`. */
export function createProjectPage(input: ProjectPageCreateInput): Promise<ProjectPageCreateResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectPageCreateResult>("projects.project_page_create", {
      project_id: input.projectId,
      section: input.section,
      title: input.title,
      template: input.template ?? null,
      created_by: input.createdBy ?? null,
      session_id: input.sessionId ?? null,
      profile_id: input.profileId ?? null,
      ...(input.fields ? { fields: starterFields(input.fields) } : {}),
    }),
  );
}

function starterFields(fields: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(fields)) {
    const text = value.trim();
    if (text) out[name] = text;
  }
  return out;
}

// ----- Mark read (C-043) -----------------------------------------------------

export type ProjectPageRead = Readonly<{
  /** The page's absolute path (ProjectDocSummary.path). */
  path: string;
  read_at: number;
  read_sha256: string;
  /** True when the page changed (or went away) after it was marked read. */
  changed_since_read: boolean;
}>;

export type ProjectPageReadsResult = Readonly<{
  project_id: string;
  reads: readonly ProjectPageRead[];
}>;

export type ProjectPageMarkReadResult = Readonly<{
  project_id: string;
  path: string;
  /** The receipt, or null after marking unread. */
  read: ProjectPageRead | null;
}>;

export function listProjectPageReads(project_id: string): Promise<ProjectPageReadsResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectPageReadsResult>("projects.project_page_reads", { project_id }),
  );
}

/** Marks the page read as it is now (`read` true) or unread. Refused with `not_a_page`. */
export function markProjectPageRead(
  project_id: string,
  path: string,
  read = true,
): Promise<ProjectPageMarkReadResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectPageMarkReadResult>("projects.project_page_mark_read", { project_id, path, read }),
  );
}

// ----- Decision backlinks (C-075) --------------------------------------------

export type ProjectDecisionBacklink = Readonly<{
  kind: string;
  slug: string;
  title: string;
  path: string;
  section: string | null;
}>;

export type ProjectDecisionBacklinksResult = Readonly<{
  project_id: string;
  /** Decision alias ("D-112") -> the pages citing it, newest page first. */
  backlinks: Readonly<Record<string, readonly ProjectDecisionBacklink[]>>;
}>;

export function readProjectDecisionBacklinks(project_id: string): Promise<ProjectDecisionBacklinksResult> {
  return withProjectPageRefusals(() =>
    invokeBackend<ProjectDecisionBacklinksResult>("projects.project_decision_backlinks", { project_id }),
  );
}

// Git history for a single admitted page (C45).
export type ProjectPageKey = Readonly<{ project_id: string; kind: string; slug: string }>;
export type ProjectHistoryEntry = Readonly<{
  commit: string;
  parent: string | null;
  recorded_at: number;
  claimed_at: number;
  saved_at: number | null;
  source: "save" | "observed" | "baseline" | "outside_commit";
  writer_kind: "local_user" | "unknown" | "claimed";
  writer_label: string;
  summary: string;
  recorded_by_lens: boolean;
}>;
export type ProjectPageHistory = Readonly<{
  state: "ok" | "not_enrolled" | "unavailable";
  reason: string | null;
  entries: readonly ProjectHistoryEntry[];
  pending: readonly {
    action_id: string;
    seq: number;
    path: string;
    saved_at: number;
    source: "save" | "observed";
    state: "pending" | "failed" | "partial" | "unknown" | "held";
    reason: string;
  }[];
  has_more: boolean;
  next_before: string | null;
}>;
export type ProjectPageDiff = Readonly<{
  commit: string;
  parent: string | null;
  path: string;
  text: string;
  added: number;
  removed: number;
  truncated: boolean;
  content: string | null;
}>;
export type ProjectStatisticsSnapshot = Readonly<{
  project_id: string;
  days: 7 | 14;
  timezone: string;
  start_ms: number;
  end_ms: number;
  total: number;
  missing: number;
  partial: boolean;
  tickets: { ref: string; opened_ms: number | null; closed_ms: number | null; assignee: string; cycle_minutes: number | null }[];
  reviews: { ref: string; at_ms: number; verdict: "passed" | "held" }[];
  builds: { ref: string; run_id: string; at_ms: number; status: "passed" | "failed" | "interrupted" | "unknown" }[];
}>;

export function readProjectStatistics(project_id: string, days: 7 | 14, timezone: string) {
  return invokeBackend<ProjectStatisticsSnapshot>("projects.project_statistics", { project_id, days, timezone });
}

export type ProjectPageInventory = Readonly<{
  state: "not_enrolled" | "enrolled" | "enrollment_interrupted" | "refused";
  reason: string | null;
  digest: string;
  tracked_count: number;
  excluded_count: number;
}>;
export type ProjectPageEnrollment = Readonly<{
  status: "enrolled" | "refused";
  reason: string | null;
  baseline_commit: string | null;
  deferred: readonly string[];
}>;

export function readProjectPageHistory(input: ProjectPageKey & { before?: string; limit?: number }) {
  return withProjectPageRefusals(() => invokeBackend<ProjectPageHistory>("projects.project_page_history", { ...input }));
}
export function readProjectPageDiff(input: ProjectPageKey & { commit: string }) {
  return withProjectPageRefusals(() => invokeBackend<ProjectPageDiff>("projects.project_page_diff", { ...input }));
}
export function readProjectPageInventory(project_id: string) {
  return withProjectPageRefusals(() => invokeBackend<ProjectPageInventory>("projects.project_page_inventory", { project_id }));
}
export function enrollProjectPages(project_id: string, digest: string) {
  return withProjectPageRefusals(() => invokeBackend<ProjectPageEnrollment>("projects.project_page_enroll", { project_id, digest, confirmed: true }));
}
