// Navigation and backend-verified resolution for Nerve Center project/page links.
import type { LensProjectsRuntime } from "@/runtime";
import { isPhoneWorkbench, setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { closeRailPeek } from "@/stores/workbench/railShell";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import {
  defaultSectionForKind,
  normalizePosixExact,
  parseProjectDataFilePath,
  type ProjectPageKind,
  type ProjectPageLinkTarget,
} from "./projectPageUri";

export {
  defaultSectionForKind,
  formatProjectPageLink,
  humanizeProjectPageSlug,
  parseProjectDataFilePath,
  parseProjectPageHref,
  parseProjectPageLink,
  PROJECT_PAGE_REF_PREFIX,
  PROJECT_PAGE_SCHEME,
  projectPageKindLabel,
  projectPageRefHref,
  type ProjectDataFilePathCandidate,
  type ProjectPageKind,
  type ProjectPageLinkTarget,
} from "./projectPageUri";

export type ResolvedProjectPage = Readonly<
  ProjectPageLinkTarget & {
    section: string | null;
    title?: string;
  }
>;

export type ProjectPageNavigator = Readonly<{
  to(ref: ReturnType<typeof projectsDashboardViewRef>): void;
}>;

/**
 * The active runtime's project page reader (`runtime.projects.readDoc`). The
 * host boundary supplies it; there is no concrete-runtime default, so a
 * substitute runtime is never skipped.
 */
export type ProjectDocReader = LensProjectsRuntime["readDoc"];

/**
 * Verify that `rawPath` is actually a Nerve Center page owned by the named
 * project (by matching `doc.path` from `projects.project_doc_read`). Fails
 * closed (returns `null`) for unrelated repos, missing pages, or when no
 * runtime reader was supplied.
 */
export async function resolveProjectPageFromFilePath(
  rawPath: string,
  options: { readDoc?: ProjectDocReader | null },
): Promise<ResolvedProjectPage | null> {
  const candidate = parseProjectDataFilePath(rawPath);
  if (!candidate) return null;
  const readDoc = options.readDoc;
  if (!readDoc) return null;
  try {
    const doc = await readDoc(candidate.projectId, candidate.kind, candidate.slug);
    if (!doc || typeof doc.path !== "string") return null;
    const docPath = normalizePosixExact(doc.path.trim());
    if (!docPath) return null;
    const redirected =
      doc.project_id === candidate.projectId &&
      doc.redirected_from === candidate.slug &&
      (doc.slug !== candidate.slug || doc.kind !== candidate.kind);
    if (redirected) {
      const canonical = parseProjectDataFilePath(docPath);
      if (
        !canonical ||
        canonical.projectId !== candidate.projectId ||
        canonical.kind !== doc.kind ||
        canonical.slug !== doc.slug
      ) {
        return null;
      }
    } else if (
      docPath !== candidate.path ||
      doc.project_id !== candidate.projectId ||
      doc.kind !== candidate.kind ||
      doc.slug !== candidate.slug
    ) {
      return null;
    }
    const resolvedKind = (doc.kind || candidate.kind) as ProjectPageKind;
    const section =
      typeof doc.section === "string" && doc.section.trim()
        ? doc.section.trim()
        : defaultSectionForKind(resolvedKind);
    return {
      projectId: candidate.projectId,
      kind: resolvedKind,
      slug: doc.slug,
      section,
      ...(typeof doc.title === "string" && doc.title.trim() ? { title: doc.title.trim() } : {}),
      ...(candidate.anchor ? { anchor: candidate.anchor } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Open a Nerve Center page directly in its project's Nerve Center reader on
 * both desktop and phone. Dismisses mobile drawers/rail peeks first so the
 * reader is immediately visible.
 */
export function openProjectPageInNerveCenter(
  target: ProjectPageLinkTarget & { section?: string | null },
  navigation: ProjectPageNavigator | null | undefined,
): boolean {
  if (!navigation) return false;
  closeRailPeek();
  if (isPhoneWorkbench()) setPhoneFilesDrawer(null);
  const section = target.section ?? defaultSectionForKind(target.kind);
  navigation.to(
    projectsDashboardViewRef(target.projectId, {
      tab: "nerve-center",
      page: { kind: target.kind, slug: target.slug },
      section,
    }),
  );
  return true;
}

/**
 * Verify a raw `file://` or absolute path under a project's data directory and
 * open it directly in that project's Nerve Center reader when verified.
 */
export async function openProjectPageFromFilePath(
  rawPath: string,
  options: {
    navigation?: ProjectPageNavigator | null;
    readDoc?: ProjectDocReader | null;
  },
): Promise<boolean> {
  if (!options.navigation) return false;
  const resolved = await resolveProjectPageFromFilePath(rawPath, { readDoc: options.readDoc });
  if (!resolved) return false;
  return openProjectPageInNerveCenter(resolved, options.navigation);
}
