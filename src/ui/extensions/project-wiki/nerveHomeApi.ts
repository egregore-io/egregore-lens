// Nerve Center home: the calls the home, the section pages and the two dialogs
// make (iteration 6, lane A1, rows C-038 to C-041).
//
// The backend (sections.json, the template catalogue, project_page_create and
// read receipts) is lane A2's. This file is the seam: the UI only ever calls a
// NerveHomeApi. `createNerveHomeApi(backend)` takes A2's host calls as they are
// (the `Host*` types below mirror their exact signatures in
// lanes/a2-backend.md) and maps them to what the UI draws. A missing call falls
// back to what Lens knows on its own: the six seeded sections, the built-in
// templates, no read state, and Create and New section switched off with their
// reasons. Integration is one line, DEFAULT_NERVE_HOME_API below:
//   createNerveHomeApi({ readProjectSections, addProjectSection,
//     listProjectPageTemplates, createProjectPage, listProjectPageReads })
import { createContext, createElement, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import {
  addProjectSection,
  createProjectPage,
  listProjectPageReads,
  listProjectPageTemplates,
  markProjectPageRead,
  readProjectSections,
  type ProjectDocSummary,
} from "@/ui/extensions/host";
import { SECTION_DEFAULTS, nerveSectionLabel } from "./sections";

// --- A2's host shapes (exact; see lanes/a2-backend.md "Exact host API") -------

export type HostProjectSection = {
  id: string;
  label: string;
  /** The folder new pages go to ("plans", "docs" or "reports"). */
  kind: string;
  /** Null: New makes a blank page. */
  template: string | null;
  icon: string | null;
  hidden: boolean;
  source: "seeded" | "project";
  /** "Lens" for the seeded six. */
  created_by: string;
  created_at: number;
  page_count: number;
};
export type HostProjectSectionsResult = { project_id: string; path: string; sections: readonly HostProjectSection[] };
export type HostAddProjectSectionInput = {
  label: string;
  template?: string | null;
  icon?: string | null;
  createdBy?: string | null;
};
export type HostProjectPageTemplate = {
  id: string;
  label: string;
  description: string;
  icon: string | null;
  section: string | null;
  approved?: boolean;
  sha256?: string;
  created_by?: string | null;
  pending_content?: string | null;
  approved_content?: string | null;
  plugins: readonly string[];
  source: "built_in" | "project";
  path: string;
};
export type HostProjectPageTemplatesResult = { project_id: string; templates: readonly HostProjectPageTemplate[] };
export type HostProjectPageCreateInput = {
  projectId: string;
  section: string;
  title: string;
  /** Omit: the section's template; "": a blank page. */
  template?: string;
  createdBy?: string | null;
  sessionId?: string | null;
  profileId?: string | null;
  /** Starter values for the template's placeholders (C-041): a brief's `ticket` and `bottom_line`. */
  fields?: Readonly<Record<string, string>> | null;
};
export type HostProjectPageCreateResult = {
  project_id: string;
  section: string;
  template: string | null;
  page: ProjectDocSummary;
};
export type HostProjectPageRead = { path: string; read_at: number; read_sha256: string; changed_since_read: boolean };
export type HostProjectPageReadsResult = { project_id: string; reads: readonly HostProjectPageRead[] };

/** A2's host calls, passed straight in. Each is optional: what is missing falls back. */
export type NerveHomeBackend = Partial<{
  readProjectSections(projectId: string): Promise<HostProjectSectionsResult>;
  addProjectSection(projectId: string, input: HostAddProjectSectionInput): Promise<HostProjectSectionsResult>;
  listProjectPageTemplates(projectId: string): Promise<HostProjectPageTemplatesResult>;
  createProjectPage(input: HostProjectPageCreateInput): Promise<HostProjectPageCreateResult>;
  listProjectPageReads(projectId: string): Promise<HostProjectPageReadsResult>;
  markProjectPageRead(projectId: string, path: string, read: boolean): Promise<{ read: HostProjectPageRead | null }>;
}>;

// --- What the UI draws ---------------------------------------------------------

/** Where a section's pages are kept. A2 keeps every section in the Nerve Center. */
export type NerveSectionStorage =
  | Readonly<{ kind: "nerve-center" }>
  | Readonly<{ kind: "repo"; repo: string }>;

/** One visible section of a project's Nerve Center. */
export type NerveSectionRecord = Readonly<{
  /** A seeded id (`briefs` … `contracts`) or a project's own section id. */
  id: string;
  /** What Operator sees. `specs` is "Designs". */
  label: string;
  /** The template New uses; null makes a blank page. */
  template: string | null;
  /** Who made the section; null when it ships with Lens. */
  madeBy: string | null;
  storage: NerveSectionStorage;
  /** A icon name (bookOpen, activity, compass, layers, term, shield), when set. */
  icon: string | null;
}>;

/** One template in the catalogue. */
export type NerveTemplate = Readonly<{
  id: string;
  label: string;
  /** One plain line: what a page made from it is for. */
  description: string;
  /** The section a new page from it goes to unless Operator picks another; null when it names none. */
  section: string | null;
  approved?: boolean;
  sha256?: string;
  created_by?: string | null;
  pending_content?: string | null;
  approved_content?: string | null;
  origin: "built_in" | "project";
}>;

export type NervePageCreateInput = Readonly<{
  projectId: string;
  section: string;
  title: string;
  /** The picked template; null or the section's own leaves the backend to use the section's. */
  template: string | null;
  /** Starter values for the template's placeholders; empty ones are left out. */
  fields?: Readonly<Record<string, string>>;
}>;

/** The saved page, so the dialog can open it. */
export type NervePageCreateResult = Readonly<{
  slug: string;
  /** Absolute path of the new file. Never shown as a label. */
  path: string;
  /** The doc kind the reader opens it as. */
  kind: "plans" | "docs" | "reports";
  title: string;
}>;

/** One page the local person has read (C-043 receipts). */
export type NervePageRead = Readonly<{
  path: string;
  changedSinceRead: boolean;
  /** The SHA-256 of the revision that was read: a page showing other bytes is not read. */
  readSha256?: string;
}>;

/** What the home calls. Reads never throw; writes reject with a plain message. */
export type NerveHomeApi = Readonly<{
  listSections(projectId: string): Promise<readonly NerveSectionRecord[]>;
  listTemplates(projectId: string): Promise<readonly NerveTemplate[]>;
  /** Null when creating works; otherwise the plain reason it is switched off. */
  createUnavailableReason: string | null;
  createPage(input: NervePageCreateInput): Promise<NervePageCreateResult>;
  /** Null when adding a section works; otherwise the reason it is switched off. */
  addSectionUnavailableReason: string | null;
  /** Adds a section; resolves to the visible sections after it. */
  addSection(projectId: string, input: Readonly<{ label: string; template: string | null }>): Promise<readonly NerveSectionRecord[]>;
  /**
   * The local person's read receipts. Null when the build keeps no read state:
   * then no read/new chip is shown, never a guess.
   */
  listReadPages(projectId: string): Promise<readonly NervePageRead[] | null>;
  /**
   * C-043: marks a page read as it is now (`read` true) or unread. Absent when the
   * build keeps no read state: then the page shows no Mark read toggle.
   */
  markPageRead?(projectId: string, path: string, read: boolean): Promise<void>;
}>;

export const CREATE_UNAVAILABLE_REASON = "Creating a page from a template is not in this build yet.";
export const ADD_SECTION_UNAVAILABLE_REASON = "Adding a section comes in a later update.";

/** Built-in templates, as A2 ships them (page_templates.py BUILT_IN_TEMPLATES), in its order. */
export const BUILT_IN_TEMPLATES: readonly NerveTemplate[] = [
  { id: "note", label: "Document", description: "Notes and supporting material", section: "documents", origin: "built_in" },
  { id: "decision", label: "Decision", description: "A ruling and its original question", section: "decisions", origin: "built_in" },
  { id: "rca", label: "Root cause analysis", description: "What happened and what will prevent it", section: "rcas", origin: "built_in" },
  { id: "design-review", label: "Design review", description: "Review a design", section: "specs", origin: "built_in" },
  { id: "install-steps", label: "Install steps", description: "Prepare, install, check and roll back", section: "documents", origin: "built_in" },
  { id: "brief", label: "Brief", description: "Where something stands, and what you need to do", section: "briefs", origin: "built_in" },
  { id: "report", label: "Report", description: "Technical findings in inverted-pyramid order", section: "reports", origin: "built_in" },
  { id: "report-24h", label: "24-hour report", description: "What happened over the last 24 hours", section: "reports", origin: "built_in" },
  { id: "plan", label: "Plan", description: "Goals, non-goals, design notes, tasks", section: "plans", origin: "built_in" },
  { id: "design", label: "Design", description: "A design with versions and verdicts", section: "specs", origin: "built_in" },
  { id: "runbook", label: "Runbook", description: "Run, undo, verify", section: "documents", origin: "built_in" },
  { id: "contract", label: "Contract", description: "What a part of the system promises, and its tests", section: "documents", origin: "built_in" },
];

export const SEEDED_SECTIONS: readonly NerveSectionRecord[] = SECTION_DEFAULTS.map(([id, template, icon]) => ({
  id,
  label: nerveSectionLabel(id),
  template,
  madeBy: null,
  storage: { kind: "nerve-center" } as const,
  icon,
}));

/** A2's section as the UI draws it. */
export function sectionFromHost(section: HostProjectSection): NerveSectionRecord {
  const seeded = section.source === "seeded" || !section.created_by || section.created_by === "Lens";
  return {
    id: section.id,
    label: section.label,
    template: section.template,
    madeBy: seeded ? null : section.created_by,
    storage: { kind: "nerve-center" },
    icon: section.icon,
  };
}

/** A2's template as the UI draws it. */
export function templateFromHost(template: HostProjectPageTemplate): NerveTemplate {
  return {
    id: template.id,
    label: template.label,
    description: template.description,
    section: template.section,
    ...(template.approved != null && {approved:template.approved}),
    ...(template.sha256 && {sha256:template.sha256}),
    ...(template.created_by && {created_by:template.created_by}),
    ...(template.pending_content && {pending_content:template.pending_content}),
    ...(template.approved_content && {approved_content:template.approved_content}),
    origin: template.source,
  };
}

function visibleSections(result: HostProjectSectionsResult): NerveSectionRecord[] {
  return result.sections.filter((section) => !section.hidden).map(sectionFromHost);
}

function pageKind(kind: string): NervePageCreateResult["kind"] {
  return kind === "plans" || kind === "reports" ? kind : "docs";
}

/** The label of a template id, from a catalogue (falls back to the id written as words). */
export function nerveTemplateLabel(templates: readonly NerveTemplate[], id: string | null): string {
  if (!id) return "Blank page";
  const found = templates.find((template) => template.id === id);
  if (found) return found.label;
  const words = id.replace(/[-_]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}

/** The template a new page in this section starts from (the section's own, else the first that targets it). */
export function defaultTemplateFor(
  section: string | null | undefined,
  sections: readonly NerveSectionRecord[],
  templates: readonly NerveTemplate[],
): string | null {
  if (!section) return templates[0]?.id ?? null;
  const own = sections.find((entry) => entry.id === section)?.template;
  if (own && templates.some((template) => template.id === own)) return own;
  return templates.find((template) => template.section === section)?.id ?? own ?? templates[0]?.id ?? null;
}

/** "kept in the Nerve Center" or "kept in <repo>". */
export function nerveStorageLabel(storage: NerveSectionStorage): string {
  return storage.kind === "repo" ? `kept in ${storage.repo}` : "kept in the Nerve Center";
}

/** "ships with Lens" or "made by <name>". */
export function nerveOriginLabel(madeBy: string | null): string {
  return madeBy ? `made by ${madeBy}` : "ships with Lens";
}

/** "ships with Lens" or "made for this project". */
export function templateOriginLabel(origin: NerveTemplate["origin"]): string {
  return origin === "built_in" ? "ships with Lens" : "made for this project";
}

/** Section label for any id: a record's label first, then the seeded label, then the id. */
export function sectionLabelFrom(sections: readonly NerveSectionRecord[], id: string): string {
  return sections.find((section) => section.id === id)?.label ?? nerveSectionLabel(id);
}

/** Builds the home's API from A2's host calls (any subset). */
export function createNerveHomeApi(backend: NerveHomeBackend = {}): NerveHomeApi {
  const { readProjectSections, addProjectSection, listProjectPageTemplates, createProjectPage, listProjectPageReads, markProjectPageRead } =
    backend;
  return {
    listSections: async (projectId) => {
      if (!readProjectSections) return SEEDED_SECTIONS;
      try {
        const sections = visibleSections(await readProjectSections(projectId));
        return sections.length ? sections : SEEDED_SECTIONS;
      } catch {
        return SEEDED_SECTIONS;
      }
    },
    listTemplates: async (projectId) => {
      if (!listProjectPageTemplates) return BUILT_IN_TEMPLATES;
      try {
        const templates = (await listProjectPageTemplates(projectId)).templates.map(templateFromHost);
        return templates.length ? templates : BUILT_IN_TEMPLATES;
      } catch {
        return BUILT_IN_TEMPLATES;
      }
    },
    createUnavailableReason: createProjectPage ? null : CREATE_UNAVAILABLE_REASON,
    createPage: async ({ projectId, section, title, template, fields }) => {
      if (!createProjectPage) throw new Error(CREATE_UNAVAILABLE_REASON);
      // A2: pass `template` only when it differs from the section's own.
      let sectionTemplate: string | null | undefined;
      if (template !== null && readProjectSections) {
        try {
          sectionTemplate = (await readProjectSections(projectId)).sections.find((entry) => entry.id === section)?.template;
        } catch {
          sectionTemplate = undefined;
        }
      }
      const input: HostProjectPageCreateInput = { projectId, section, title };
      if (template !== null && template !== sectionTemplate) input.template = template;
      const starter = Object.fromEntries(
        Object.entries(fields ?? {})
          .map(([name, value]) => [name, value.trim()] as const)
          .filter(([, value]) => value),
      );
      if (Object.keys(starter).length) input.fields = starter;
      const { page } = await createProjectPage(input);
      return { slug: page.slug, path: page.path, kind: pageKind(page.kind), title: page.title };
    },
    addSectionUnavailableReason: addProjectSection ? null : ADD_SECTION_UNAVAILABLE_REASON,
    addSection: async (projectId, { label, template }) => {
      if (!addProjectSection) throw new Error(ADD_SECTION_UNAVAILABLE_REASON);
      return visibleSections(await addProjectSection(projectId, { label, template }));
    },
    listReadPages: async (projectId) => {
      if (!listProjectPageReads) return null;
      try {
        return (await listProjectPageReads(projectId)).reads.map((read) => ({
          path: read.path,
          changedSinceRead: read.changed_since_read,
          readSha256: read.read_sha256,
        }));
      } catch {
        return null;
      }
    },
    ...(markProjectPageRead
      ? {
          markPageRead: async (projectId: string, path: string, read: boolean) => {
            await markProjectPageRead(projectId, path, read);
          },
        }
      : {}),
  };
}

/**
 * The API the app uses: A2's host calls. Each is reached when called, not when this
 * module loads, so a test that mocks the host without them still loads the page.
 */
export const DEFAULT_NERVE_HOME_API: NerveHomeApi = createNerveHomeApi({
  readProjectSections: (projectId) => readProjectSections(projectId),
  addProjectSection: (projectId, input) => addProjectSection(projectId, input),
  listProjectPageTemplates: (projectId) => listProjectPageTemplates(projectId),
  createProjectPage: (input) => createProjectPage(input),
  listProjectPageReads: (projectId) => listProjectPageReads(projectId),
  markProjectPageRead: (projectId, path, read) => markProjectPageRead(projectId, path, read),
});

const NerveHomeApiContext = createContext<NerveHomeApi>(DEFAULT_NERVE_HOME_API);

/** Supplies a NerveHomeApi (tests, or a host that wires its own). */
export function NerveHomeApiProvider({ api, children }: { api: NerveHomeApi; children: ReactNode }) {
  return createElement(NerveHomeApiContext.Provider, { value: api }, children);
}

export function useNerveHomeApi(): NerveHomeApi {
  return useContext(NerveHomeApiContext);
}

/** The project's sections and templates, seeded until the backend answers. `revision` reads them again. */
export function useNerveCatalogue(projectId: string | null, revision: number = 0, needTemplates = true): {
  sections: readonly NerveSectionRecord[];
  templates: readonly NerveTemplate[];
} {
  const api = useNerveHomeApi();
  const [sections, setSections] = useState<{ projectId: string; rows: readonly NerveSectionRecord[] }>();
  const [templates, setTemplates] = useState<{ projectId: string; rows: readonly NerveTemplate[] }>();
  const [liveRevision, setLiveRevision] = useState(0);
  useEffect(() => {
    if (!projectId) return undefined;
    const onChanged = (event: Event) => {
      const detail = ((event as CustomEvent).detail ?? {}) as Record<string, unknown>;
      const id = detail.id ?? detail.project_id;
      if (typeof id === "string" && id && id !== projectId) return;
      if (detail.sections || detail.template_review || detail.doc_kind === "templates" || missedEvents(detail)) {
        setLiveRevision((value) => value + 1);
      }
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId]);
  useEffect(() => {
    if (!projectId) return;
    let current = true;
    void api.listSections(projectId).then(rows => {
      if (current) setSections({ projectId, rows });
    });
    return () => { current = false; };
  }, [api, projectId, revision, liveRevision]);
  useEffect(() => {
    if (!projectId || !needTemplates) return;
    let current = true;
    void api.listTemplates(projectId).then(rows => {
      if (current) setTemplates({ projectId, rows });
    });
    return () => { current = false; };
  }, [api, projectId, revision, liveRevision, needTemplates]);
  return {
    sections: sections?.projectId === projectId ? sections.rows : SEEDED_SECTIONS,
    templates: templates?.projectId === projectId ? templates.rows : BUILT_IN_TEMPLATES,
  };
}

/** Read state of a page: "new" (never read), "changed" (changed since read) or "read". */
export type NervePageReadState = "new" | "changed" | "read";

// A page marked read or unread (C-043): every read-state reader in the app reads
// the receipts again, so the home's and the section's chips follow the page's toggle.
let readsEpoch = 0;
const readsListeners = new Set<() => void>();
function subscribeReads(listener: () => void): () => void {
  readsListeners.add(listener);
  return () => readsListeners.delete(listener);
}

/** Tells every read-state reader that a page's receipt changed. */
export function noteNervePageReadChanged(): void {
  readsEpoch += 1;
  for (const listener of [...readsListeners]) listener();
}

/**
 * A page's read state for the revision shown: no receipt is "new"; a receipt for
 * other bytes (the backend says so, or its hash is not `sha256`) is "changed".
 */
export function nervePageReadState(receipt: NervePageRead | undefined, sha256?: string | null): NervePageReadState {
  if (!receipt) return "new";
  if (receipt.changedSinceRead) return "changed";
  return sha256 && receipt.readSha256 && receipt.readSha256 !== sha256 ? "changed" : "read";
}

/** Read states by path, or null when the build keeps no read state. */
export function useNerveReadPages(
  projectId: string | null,
  revision: number = 0,
): ReadonlyMap<string, NervePageReadState> | null {
  const receipts = useNerveReadReceipts(projectId, revision);
  return useMemo(
    () => (receipts ? new Map([...receipts].map(([path, receipt]) => [path, nervePageReadState(receipt)] as const)) : null),
    [receipts],
  );
}

/** The local person's read receipts by path, or null when the build keeps no read state. */
export function useNerveReadReceipts(
  projectId: string | null,
  revision: number = 0,
): ReadonlyMap<string, NervePageRead> | null {
  const api = useNerveHomeApi();
  const [state, setState] = useState<{ key: string; read: ReadonlyMap<string, NervePageRead> | null } | null>(null);
  const epoch = useSyncExternalStore(subscribeReads, () => readsEpoch, () => readsEpoch);
  const [liveEpoch, setLiveEpoch] = useState(0);
  useEffect(() => {
    if (!projectId) return undefined;
    const onChanged = (event: Event) => {
      const detail = ((event as CustomEvent).detail ?? {}) as Record<string, unknown>;
      const id = detail.id ?? detail.project_id;
      if (typeof id === "string" && id && id !== projectId) return;
      if (detail.doc_kind || detail.source_kind || detail.page_read || detail.page_saved || missedEvents(detail)) {
        setLiveEpoch((value) => value + 1);
      }
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
  }, [projectId]);
  const key = `${projectId ?? ""}\u0000${revision}`;
  useEffect(() => {
    if (!projectId) return undefined;
    let current = true;
    void api.listReadPages(projectId).then((reads) => {
      if (!current) return;
      setState({
        key,
        read: reads ? new Map(reads.map((read) => [read.path, read] as const)) : null,
      });
    });
    return () => {
      current = false;
    };
  }, [api, projectId, key, epoch, liveEpoch]);
  // A receipt changed elsewhere (epoch) reads again under the same key: the last
  // reading stays shown until the new one arrives, so chips and toggle do not blink.
  return state?.key === key ? state.read : null;
}
