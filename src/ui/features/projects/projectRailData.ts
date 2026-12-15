import type { ProjectMeta } from "@/ports";

export type SessionView = "recent" | "by-profile";

export const VIEW_LABEL: Record<SessionView, string> = {
  recent: "Recent",
  "by-profile": "By profile",
};

export const EMPTY_SESSION_ID_SET = new Set<string>();

export const PROJECT_THEME_COLORS = [
  {
    label: "Red",
    value: "var(--lens-project-red)",
    className: "bg-[var(--lens-project-red)]",
  },
  {
    label: "Orange",
    value: "var(--lens-project-orange)",
    className: "bg-[var(--lens-project-orange)]",
  },
  {
    label: "Amber",
    value: "var(--lens-project-amber)",
    className: "bg-[var(--lens-project-amber)]",
  },
  {
    label: "Green",
    value: "var(--lens-project-green)",
    className: "bg-[var(--lens-project-green)]",
  },
  {
    label: "Blue",
    value: "var(--lens-project-blue)",
    className: "bg-[var(--lens-project-blue)]",
  },
  {
    label: "Indigo",
    value: "var(--lens-project-indigo)",
    className: "bg-[var(--lens-project-indigo)]",
  },
  {
    label: "Purple",
    value: "var(--lens-project-purple)",
    className: "bg-[var(--lens-project-purple)]",
  },
  {
    label: "Pink",
    value: "var(--lens-project-pink)",
    className: "bg-[var(--lens-project-pink)]",
  },
];

export { PROJECT_ICONS, projectIconForValue } from "@/ui/design/projectIcons";

export function projectAccentStyle(project: Pick<ProjectMeta, "color">) {
  return project.color ? { color: project.color } : undefined;
}
