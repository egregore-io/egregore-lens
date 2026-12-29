import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import {
  projectIconForValue, surfaceUserActionError, type ProjectMeta,
} from "@/ui/extensions/host";
import { Row } from "@/ui/design/patterns";
import { Button, ProjectMark } from "@/ui/design/primitives";
import "./ProjectsHomeCards.css";

export type ProjectsHomeCardRow = {
  project: ProjectMeta;
  working: number | null;
  needs: number | null;
  blocked: number | null;
  review: number | null;
  progress?: number | null;
  todo?: number;
  backlog?: number;
  ready?: number | null;
  decisions?: number | null;
  manager: ReactNode;
  terms?: string;
  cover?: unknown;
  sources?: number;
  repos?: number;
  team?: number;
  managerName?: string;
  purpose?: string | null;
  previous?: number[];
  completions?: number[];
  pinned?: boolean;
  togglePin?(): void;
  lastActivity?: number;
  online?: number | null;
};

export function ProjectsHomeProjectMark({ project, working, size }: { size?: "default" | "lg"; project: Pick<ProjectMeta, "id" | "name" | "icon" | "color">; working?: number | null }) {
  const Icon = project.icon ? projectIconForValue(project.icon) : null;
  return <ProjectMark size={size} name={project.name} glyph={Icon ? <Icon /> : undefined} color={project.color} working={working} />;
}

export function ArchivedProjects({ projects, restore }: {
  projects: readonly ProjectMeta[]; restore(project: ProjectMeta): Promise<unknown> | void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  async function restoreOne(project: ProjectMeta) {
    setSaving(project.id);
    try { await restore(project); }
    catch (error) {
      surfaceUserActionError(error, { area: "projects", action: "restore-project", message: "Could not restore project" });
    } finally { setSaving(null); }
  }
  return <div className="ph-card-archived">
    <Button size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown /> : <ChevronRight />} Archived · {projects.length}
    </Button>
    {open && projects.map(project => <Row key={project.id}>
      <ProjectsHomeProjectMark project={project} /><span>{project.name}</span>
      <Button size="xs" variant="outline" aria-label={`Restore ${project.name}`} disabled={saving !== null}
        onClick={() => void restoreOne(project)}><RotateCcw /> Restore</Button>
    </Row>)}
  </div>;
}
