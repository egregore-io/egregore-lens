import {
  Cloud,
  Code2,
  Database,
  Folder,
  Gamepad2,
  MoreHorizontal,
  Network,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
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

export const PROJECT_ICONS: Array<{
  label: string;
  value: string;
  Icon: LucideIcon;
}> = [
  { label: "Folder", value: "folder", Icon: Folder },
  { label: "Code", value: "code", Icon: Code2 },
  { label: "Database", value: "database", Icon: Database },
  { label: "Cloud", value: "cloud", Icon: Cloud },
  { label: "Terminal", value: "terminal", Icon: SquareTerminal },
  { label: "Network", value: "network", Icon: Network },
  { label: "Game", value: "game", Icon: Gamepad2 },
  { label: "More", value: "more", Icon: MoreHorizontal },
];

export function projectIconForValue(value?: string | null): LucideIcon {
  return PROJECT_ICONS.find((item) => item.value === value)?.Icon ?? Folder;
}

export function projectAccentStyle(project: Pick<ProjectMeta, "color">) {
  return project.color ? { color: project.color } : undefined;
}
