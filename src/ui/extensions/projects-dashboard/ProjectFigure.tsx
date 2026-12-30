import { createContext, useContext } from "react";
import { cn } from "@/lib/utils";
import { EngravedFigure } from "@/ui/design/primitives";
import { ProjectLandscape, coverIndex } from "@/ui/design/ProjectLandscape";
import { usePictureFamily } from "./projectDesign";
import "./projectFigure.css";

/** The covers of the projects shown here, by project, so that one has the same everywhere. */
export const ProjectCovers = createContext<ReadonlyMap<string, unknown>>(new Map());

/** The small picture that stands for a project: its cover in Starlight, else a figure of its own. */
export function ProjectFigure({ id, cover, className }: { id: string; cover?: unknown; className?: string }) {
  const covers = useContext(ProjectCovers);
  if (usePictureFamily() !== "starlight") return <EngravedFigure seed={id} className={className} />;
  return <span className={cn("project-cover-figure", className)} aria-hidden="true">
    <ProjectLandscape index={coverIndex(id, cover ?? covers.get(id))} />
  </span>;
}
