import { useEffect, useState, type RefObject } from "react";
import { RailLine, RailLines } from "@/plugin/railLines";
import { listRegisteredProjectIntegrations } from "@/stores/extensions";
import { projectPluginPages } from "@/ui/extensions/projects-dashboard/projectDashboardTabs";
import type { DashboardPlace } from "@/ui/extensions/projects-dashboard/projectsDashboardSubView";
import { guidesOf, hasDocumentation, isKnowledgePlace, knowledgePlace, knowledgeSection } from "@/ui/extensions/project-wiki/knowledge/guides";
import type { ProjectWikiKind } from "@/ui/extensions/project-wiki/projectWikiModel";
import type { ProjectNerveIndex } from "./projectNerveIndex";

/** Where the documents of a kind stand together. */
const SECTION: Record<ProjectWikiKind, string> = { plans: "plans", docs: "documents", reports: "reports" };

/** The pages of one project in the rail, under the names people use for them. */
export function ProjectPages({ projectId, projectName, place, windowOwner, nerve, open, onMockups, bandRef }: {
  projectId: string;
  projectName: string;
  /** Null while another window of the project is open. */
  place: DashboardPlace | null;
  /** The plugin the open window belongs to. */
  windowOwner: string | null;
  nerve: ProjectNerveIndex;
  open(place: DashboardPlace): void;
  onMockups(): void;
  /** Its documents are read once this is in sight. */
  bandRef: RefObject<HTMLElement | null>;
}) {
  const [unfolded, setUnfolded] = useState<ProjectWikiKind | null>(null);
  useEffect(() => setUnfolded(null), [projectId]);
  const page = place?.tab === "nerve-center" ? place.page : null;
  const section = place?.tab === "nerve-center" && !page ? place.section ?? null : null;
  const guides = guidesOf(projectName);
  const reading = isKnowledgePlace(section) ? knowledgePlace(section!, guides) : null;
  const opened = reading?.guide ?? (guides.length === 1 ? guides[0] : null);
  const read = (guide?: string, chapter?: string) => open({ tab: "nerve-center", page: null, section: knowledgeSection(guide, chapter) });
  const documents = (kind: ProjectWikiKind, label: string) => {
    const docs = nerve.kinds.find((entry) => entry.kind === kind)?.docs ?? null;
    const shown = unfolded === kind || page?.kind === kind;
    return <div key={kind}>
      <RailLine label={label} count={docs?.length || null} current={section === SECTION[kind] || (page?.kind === kind && !docs?.some((doc) => doc.slug === page.slug))}
        onOpen={() => { setUnfolded(shown && !page ? null : kind); open({ tab: "nerve-center", page: null, section: SECTION[kind] }); }} />
      {shown ? docs?.map((doc) => (
        <RailLine key={doc.slug} indented label={doc.title || doc.slug} current={page?.kind === kind && page.slug === doc.slug}
          onOpen={() => open({ tab: "nerve-center", page: { kind, slug: doc.slug } })} />
      )) : null}
    </div>;
  };
  return (
    <section ref={bandRef as RefObject<HTMLElement>} data-rail-band="project-pages">
      <RailLines label={`Pages of ${projectName}`}>
        <RailLine label="Overview" current={place?.tab === "overview"} onOpen={() => open({ tab: "overview", page: null })} />
        <RailLine label="Tickets" current={place?.tab === "action-board"} onOpen={() => open({ tab: "action-board", page: null })} />
        {documents("plans", "Plans")}
        {documents("docs", "Docs")}
        <RailLine label="Mock-ups" onOpen={onMockups} />
        {documents("reports", "Reports")}
        {guides.length || hasDocumentation(projectName) ? <RailLine label="Knowledge Base" current={Boolean(reading && !opened)} onOpen={() => read()} /> : null}
        {reading ? guides.map((guide) => (
          <div key={guide.id}>
            <RailLine indented label={guide.name} onOpen={() => read(guide.id)} />
            {opened === guide ? <div className="lens-rail-chapters">{guide.chapters.map((chapter, at) => (
              <RailLine key={chapter.id} indented label={chapter.name} current={at === reading.chapter} onOpen={() => read(guide.id, chapter.id)} />
            ))}</div> : null}
          </div>
        )) : null}
        {projectPluginPages(listRegisteredProjectIntegrations()).map(({ id, label, owned }) => (
          <RailLine key={id} label={label} current={place ? place.tab === id : windowOwner === owned.extension.id} onOpen={() => open({ tab: id, page: null })} />
        ))}
      </RailLines>
    </section>
  );
}
