import { CoverageDoor } from "../project-wiki/CoverageDoor";
// The Control Center's Nerve Center tab (C-004, iteration 6 C-028 to
// C-041): the project's pages home, one section's landing, and, when a page is
// opened, its page, all inside the tab. "Open in its own tab" still gives a
// page a tab of its own. Sections and templates and Create a page open as
// dialogs over the tab.
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BookOpen, FolderOpen, Library, Plus, RefreshCw } from "lucide-react";
import type { Appearance } from "./projectAppearance";
import { IconButton } from "@/ui/design/primitives";
import { useProjectNerveIndex } from "../project-wiki/nerveIndex";
import { ProjectNerveHome } from "../project-wiki/ProjectWikiSurface";
import { ProjectDocumentPane } from "../project-wiki/ProjectDocumentSurface";
import type { DocumentReaderLocation } from "../project-wiki/ProjectDocumentView";
import type { ProjectDocumentRef } from "../project-wiki/projectDocumentTabs";
import { reviewProjectPageTemplate } from "@/ui/extensions/host";
import { PageDraftsProvider } from "../project-wiki/pageDrafts";
import { ProjectPageCreateDialog } from "../project-wiki/ProjectPageCreateDialog";
import { NerveSectionDialog, type SectionVisit } from "../project-wiki/NerveSectionDialog";
import { Directory, isDirectory, type DirectoryVisit } from "../project-wiki/Directory";
import { ProjectSectionPage, InboxArrivals, docRefOf, nerveSectionIcon } from "../project-wiki/ProjectSectionPage";
import { ProjectSectionTemplatesDialog } from "../project-wiki/ProjectSectionTemplatesDialog";
import {
  defaultTemplateFor,
  nerveTemplateLabel,
  useNerveCatalogue,
  useNerveHomeApi,
  useNerveReadPages,
  type NerveSectionRecord,
} from "../project-wiki/nerveHomeApi";
import {
  filterNerveDocs,
  flattenNerveDocs,
  normalizeWikiTarget,
  type ProjectWikiKind,
} from "../project-wiki/projectWikiModel";
import { nerveSectionLabel } from "../project-wiki/sections";
import { guidesOf, hasDocumentation, isKnowledgePlace, knowledgeSection } from "../project-wiki/knowledge/guides";
import { NerveHalves } from "../project-wiki/knowledge/NerveHalves";
import type { ProjectTracker } from "./overviewTrackers";
import "./control-center-tabs.css";

/** Read only when somebody opens it: the guides carry the whole list of tokens. */
const KnowledgeBase = lazy(() => import("../project-wiki/knowledge/KnowledgeBase").then(({ KnowledgeBase: component }) => ({ default: component })));
const Documentation = lazy(() => import("../project-wiki/documentation/Documentation").then(({ Documentation: component }) => ({ default: component })));

export type NerveCenterPage = Readonly<{ kind: ProjectWikiKind; slug: string; title?: string }>;

/**
 * What an opener asked the tab to show (a plan named by an Overview tracker),
 * and the section open in the tab (null or absent: the home).
 */
export type NerveCenterTarget = Readonly<{ kind?: ProjectWikiKind; slug?: string; section?: string | null }>;

export const NERVE_CENTER_NOTE = "Shared by the fleet and every session's .internal";

type CreatePreset = { template: string | null; section: string | null };

type ProjectNerveCenterTabProps = Parameters<typeof NerveCenterTab>[0];

/**
 * The Nerve Center tab. Its pages read their drafts from the app's one draft
 * store (APP_PAGE_DRAFTS, keyed per page), so every way out of a page (the
 * breadcrumb, this tab's buttons, other tabs, Back) keeps unsaved text.
 */
export function ProjectNerveCenterTab(props: ProjectNerveCenterTabProps) {
  return (
    <PageDraftsProvider>
      <NerveCenterTab key={props.projectId} {...props} />
    </PageDraftsProvider>
  );
}

function NerveCenterTab({
  layout,
  projectId,
  projectName,
  projectIcon,
  nerveRoot,
  target,
  page,
  onTarget,
  onPage,
  onOpenDocumentTab,
  onOpenFolder,
  trackers = null,
  initialReaderLocation,
  onReaderLocationChange,
  onMissingDocument,
  onDocLoaded,
  onRedirectedDocument,
}: {
  layout?: Appearance["nerve"]["layout"];
  projectId: string;
  projectName?: string;
  projectIcon?: import("lucide-react").LucideIcon;
  /** The nerve center folder, when known. */
  nerveRoot: string;
  target: NerveCenterTarget;
  page: NerveCenterPage | null;
  onTarget(target: NerveCenterTarget): void;
  onPage(page: NerveCenterPage | null): void;
  onOpenDocumentTab(page: NerveCenterPage): void;
  onOpenFolder(): void;
  /** Plans with progress (the status digest); null when unavailable. They
   * moved here from Overview (Visitor, 2 Dec: reading widgets, C-011). */
  trackers?: readonly ProjectTracker[] | null;
  /** Restored reader location (sectioned mode + active section) for `page`. */
  initialReaderLocation?: DocumentReaderLocation | null;
  /** Persists reader location updates for the open page. */
  onReaderLocationChange?: (location: { sectioned: boolean; chapterId: string | null }) => void;
  /** Called when reading the current page fails because it no longer exists. */
  onMissingDocument?: (ref: ProjectDocumentRef) => void;
  /** Called when the current page finishes loading. */
  onDocLoaded?: (ref: ProjectDocumentRef) => void;
  /** Called when reading an old slug redirected to its canonical document. */
  onRedirectedDocument?: (next: ProjectDocumentRef & { title?: string }) => void;
}) {
  const api = useNerveHomeApi();
  const [indexRevision, setIndexRevision] = useState(0);
  const guides = useMemo(() => guidesOf(projectName), [projectName]);
  const documented = hasDocumentation(projectName), canRead = documented || guides.length > 0;
  const asksGuides = isKnowledgePlace(target.section);
  // Until the project's name is there nobody knows whether it has guides.
  const knowledge = asksGuides && (canRead || projectName === undefined) ? target.section! : null;
  const section = asksGuides ? null : target.section ?? null;
  const browsing = !knowledge && !page && !normalizeWikiTarget(target.slug ?? "") ? projectId : null;
  const [catalogueRevision, setCatalogueRevision] = useState(0);
  const directory = useRef<DirectoryVisit | null>(null);
  const [visit, setVisit] = useState<SectionVisit | null>(null);
  const closeList = useCallback(() => setVisit(null), []);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [create, setCreate] = useState<CreatePreset | null>(null);
  const { sections, templates: catalogue } = useNerveCatalogue(
    browsing, catalogueRevision, Boolean(section || templatesOpen || create),
  );
  const index = useProjectNerveIndex(browsing, indexRevision, sections);
  const templates = catalogue.filter((entry) => entry.approved !== false && !entry.id.startsWith("component-"));
  const [readRevision, setReadRevision] = useState(0);
  const readPages = useNerveReadPages(browsing, readRevision);
  const returnFocus = useRef<HTMLElement | null>(null);

  // An opener that names a page (an Overview tracker, a chat link) opens it
  // here; the tab keeps its section.
  useEffect(() => {
    const slug = normalizeWikiTarget(target.slug ?? "");
    if (!slug) return;
    const kind = target.kind ?? "plans";
    onTarget({ section });
    onPage({ kind, slug });
  }, [onPage, onTarget, section, target.kind, target.slug]);

  const docs = useMemo(() => flattenNerveDocs(index.kinds.map((entry) => entry.docs)), [index]);
  const loaded = index.total !== null;
  const counts = useMemo(() => {
    if (!loaded) return null;
    const map = new Map<string, number>();
    for (const entry of sections) map.set(String(entry.id), filterNerveDocs(docs, String(entry.id)).length);
    return map;
  }, [docs, loaded, sections]);

  const openSection = useCallback((id: string | null) => {
    directory.current = null;
    onTarget({ section: id });
  }, [onTarget]);
  // The page's breadcrumb (A3): "<Project> Nerve Center" goes home, the section
  // step opens that section's landing. Both leave the page.
  const openNerveHome = useCallback(() => {
    setVisit(null);
    onTarget({ section: null });
    onPage(null);
  }, [onPage, onTarget]);
  const openSectionLanding = useCallback(
    (id: string) => {
      setVisit(null);
      if (directory.current?.section !== id) directory.current = null;
      onTarget({ section: id });
      onPage(null);
    },
    [onPage, onTarget],
  );
  const openPage = useCallback(
    (ref: { kind: ProjectWikiKind; slug: string; title?: string }) => {
      onPage(ref);
      // Receipts are read again on open; the page's Mark read (C-043) refreshes them itself.
      setReadRevision((value) => value + 1);
    },
    [onPage],
  );
  const refresh = useCallback(() => {
    setIndexRevision((value) => value + 1);
    setCatalogueRevision((value) => value + 1);
    setReadRevision((value) => value + 1);
  }, []);
  const startCreate = useCallback((preset: CreatePreset) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCreate(preset);
  }, []);
  const openTemplates = useCallback(() => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTemplatesOpen(true);
  }, []);

  const sectionRecord: NerveSectionRecord | null = section
    ? sections.find((entry) => entry.id === section) ?? {
        id: section,
        label: nerveSectionLabel(section),
        template: defaultTemplateFor(section, sections, templates) ?? "brief",
        madeBy: null,
        storage: { kind: "nerve-center" },
        icon: null,
      }
    : null;

  const listLabel = visit && (sections.find(s => s.id === visit.id)?.label ?? nerveSectionLabel(visit.id));
  const dialogs = (
    <>
      {visit && !page && !section && loaded && !create && listLabel && (
        <NerveSectionDialog visit={visit} icon={sections.find(s => s.id === visit.id)?.icon} label={listLabel} pages={filterNerveDocs(docs, visit.id)}
          onClose={closeList}
          onRead={(ref, position) => { setVisit(position); openPage(ref); }}
          onTemplate={() => startCreate({ template: "rca", section: "rcas" })} />
      )}
      {templatesOpen ? (
        <ProjectSectionTemplatesDialog
          sections={sections}
          templates={catalogue}
          onReview={async (id, hash) => {
            await reviewProjectPageTemplate(projectId, id, hash);
            setCatalogueRevision(value => value + 1);
          }}
          counts={counts}
          addSectionUnavailableReason={api.addSectionUnavailableReason}
          onAddSection={async (input) => {
            await api.addSection(projectId, input);
            setCatalogueRevision((value) => value + 1);
          }}
          returnFocusTo={returnFocus.current}
          onOpenSection={(id) => {
            setTemplatesOpen(false);
            onPage(null);
            openSection(id);
          }}
          onClose={() => setTemplatesOpen(false)}
        />
      ) : null}
      {create ? (
        <ProjectPageCreateDialog
          projectId={projectId}
          projectName={projectName}
          sections={sections}
          templates={templates}
          initialTemplate={create.template}
          initialSection={create.section}
          returnFocusTo={returnFocus.current}
          onClose={() => setCreate(null)}
          onCreated={(created) => {
            setCreate(null);
            // The backend emits projects_changed for other surfaces.
            setIndexRevision(revision => revision + 1);
            openPage({ kind: created.kind, slug: created.slug, title: created.title });
          }}
        />
      ) : null}
    </>
  );

  if (page) {
    return (
      <div className="lens-nerve-tab lens-nerve-tab-page">
        {sectionRecord && directory.current?.section === section && (
          <button type="button" className="nerve-list-return" aria-label={`Back to ${sectionRecord.label}`} onClick={() => onPage(null)}>
            <ArrowLeft size={16} aria-hidden="true" />{sectionRecord.label}
          </button>
        )}
        {visit && <button type="button" className="nerve-list-return" aria-label={`Back to ${listLabel}`} onClick={() => onPage(null)}>
          <ArrowLeft size={16} aria-hidden="true" />{listLabel}
        </button>}
        <ProjectDocumentPane
          key={`${projectId}\u0000${page.kind}\u0000${page.slug}`}
          documentRef={{ projectId, kind: page.kind, slug: page.slug }}
          onOpenDocument={(next) => onPage({ kind: next.kind, slug: next.slug, ...(next.title ? { title: next.title } : {}) })}
          onRedirected={onRedirectedDocument}
          projectName={projectName}
          onOpenNerveHome={openNerveHome}
          onOpenSection={openSectionLanding}
          // The breadcrumb is the way back; "Open in its own tab" sits in the page's header.
          onOpenInOwnTab={() => onOpenDocumentTab(page)}
          initialReaderLocation={initialReaderLocation}
          onReaderLocationChange={onReaderLocationChange}
          onMissingDocument={onMissingDocument}
          onDocLoaded={onDocLoaded}
        />
        {dialogs}
      </div>
    );
  }

  if (knowledge) {
    return (
      <div className="lens-nerve-tab lens-nerve-knowledge">
        <Suspense fallback={null}>
          {documented ? <Documentation place={knowledge} onPlace={(place) => onTarget({ section: place })} onRecords={() => openSection(null)} />
            : guides.length > 0 && <KnowledgeBase guides={guides} place={knowledge} onPlace={(place) => onTarget({ section: place })} onRecords={() => openSection(null)} />}
        </Suspense>
      </div>
    );
  }

  // At narrow widths the left bar is only the spine, so the sections ride
  // along the top of the tab (Visitor: at 736 the section rail is the spine).
  const sectionStrip = (
    <nav className="lens-nerve-strip" aria-label="Nerve Center sections">
      <button
        type="button"
        className="lens-nerve-strip-item"
        aria-current={section === null ? "page" : undefined}
        onClick={() => openSection(null)}
      >
        <Library aria-hidden="true" className="lens-nerve-button-icon" />
        Home
      </button>
      {sections.map((entry) => {
        const Icon = nerveSectionIcon(entry.id, entry.icon);
        const count = counts?.get(String(entry.id));
        return (
          <button
            key={entry.id}
            type="button"
            className="lens-nerve-strip-item"
            aria-current={section === entry.id ? "page" : undefined}
            onClick={() => openSection(String(entry.id))}
          >
            <Icon aria-hidden="true" className="lens-nerve-button-icon" />
            {entry.label}
            {count !== undefined ? <span className="lens-nerve-count">{count}</span> : null}
          </button>
        );
      })}
    </nav>
  );

  if (sectionRecord && isDirectory(sectionRecord.id)) {
    const { id, template } = sectionRecord;
    const newLabel = id === "rcas" ? "Use RCA template"
      : template ? `New ${nerveTemplateLabel(templates, template).toLowerCase()}` : "New page";
    return (
      <div className="lens-nerve-tab lens-nerve-shell">
        <Directory key={id} projectId={projectId} projectIcon={projectIcon} projectName={projectName} sections={sections} section={sectionRecord}
          docs={loaded ? filterNerveDocs(docs, id) : null} readPages={readPages}
          visit={directory.current?.section === id ? directory.current : null}
          onHome={() => openSection(null)} onSection={openSection}
          newLabel={newLabel} onNew={() => startCreate({ section: id, template })}
          onRead={(doc, position) => { directory.current = position; openPage(docRefOf(doc)); }}
          failed={Boolean(index.failed)} onRefresh={refresh}>
          {id === "documents" && <CoverageDoor scope={{ project_id: projectId }} />}
          {id === "reports" && <InboxArrivals projectId={projectId} onOpenDocument={ref => { refresh(); openPage(ref); }} />}
        </Directory>
        {dialogs}
      </div>
    );
  }

  if (sectionRecord) {
    return (
      <div className="lens-nerve-tab lens-nerve-shell">
        {sectionStrip}
        <ProjectSectionPage
          projectId={projectId}
          section={sectionRecord}
          docs={loaded ? filterNerveDocs(docs, String(sectionRecord.id)) : null}
          templates={templates}
          readPages={readPages}
          onHome={() => openSection(null)}
          onNew={(id, template) => startCreate({ section: id, template })}
          onOpenDocument={openPage}
          failed={Boolean(index.failed)}
          onRefresh={refresh}
        />
        {dialogs}
      </div>
    );
  }

  const halves = canRead && <NerveHalves value="records" onChange={() => openSection(knowledgeSection())} />;
  return (
    <div className="lens-nerve-tab lens-nerve-shell">
      <ProjectNerveHome
        projectId={projectId}
        projectName={projectName}
        index={index}
        sections={sections}
        readPages={readPages}
        trackers={trackers}
        onOpenTemplates={openTemplates}
        onOpenSection={id => {
          if (isDirectory(id)) openSection(id);
          else setVisit({ id, top: 0, trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null });
        }}
        onOpenDocument={openPage}
        onCreate={() => startCreate({ template: null, section: null })}
        onNewReport={() => startCreate({ template: "report", section: "reports" })}
        onNewBrief={() => startCreate({ template: "brief", section: "briefs" })}
        onRefresh={refresh}
        layout={layout}
        halves={halves}
        tools={
          <>
            {nerveRoot ? (
              <span className="lens-nerve-folder" role="group" aria-label="Nerve center folder">
                <IconButton size="icon-sm" variant="ghost" aria-label="Open folder" title={NERVE_CENTER_NOTE} onClick={onOpenFolder}>
                  <FolderOpen aria-hidden="true" className="lens-nerve-button-icon" />
                </IconButton>
              </span>
            ) : null}
            <IconButton size="icon-sm" variant="ghost" aria-label="Refresh pages" title="Refresh pages" onClick={refresh}>
              <RefreshCw aria-hidden="true" className="lens-nerve-button-icon" />
            </IconButton>
          </>
        }
        heading={
          <header className="lens-nerve-home-head">
            <div className="lens-nerve-heading">
              <h1 className="lens-project-wiki-title">Nerve Center</h1>
              {halves}
            </div>
            <div className="lens-nerve-home-acts">
              <button type="button" aria-label="Sections and templates" onClick={openTemplates}>
                <BookOpen aria-hidden="true" className="lens-nerve-button-icon" />
                Templates
              </button>
              <button type="button" className="lens-nerve-create" onClick={() => startCreate({ template: null, section: null })}>
                <Plus aria-hidden="true" className="lens-nerve-button-icon" />
                Create a page
              </button>
            </div>
          </header>
        }
      />
      {dialogs}
    </div>
  );
}
