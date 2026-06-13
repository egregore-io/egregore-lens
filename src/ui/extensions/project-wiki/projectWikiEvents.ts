export const PROJECT_WIKI_CLOSED_EVENT = "lens:project-wiki-closed";

export type ProjectWikiClosedPayload = {
  projectId: string;
};

export function projectWikiCompositionId(projectId: string): string {
  return `project:${projectId}`;
}
