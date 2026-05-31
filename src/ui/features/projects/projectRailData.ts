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
  { label: "Red", value: "#ef4444", className: "bg-red-500" },
  { label: "Orange", value: "#f97316", className: "bg-orange-500" },
  { label: "Amber", value: "#f59e0b", className: "bg-amber-500" },
  { label: "Green", value: "#22c55e", className: "bg-green-500" },
  { label: "Blue", value: "#3b82f6", className: "bg-blue-500" },
  { label: "Indigo", value: "#6366f1", className: "bg-indigo-500" },
  { label: "Purple", value: "#a855f7", className: "bg-purple-500" },
  { label: "Pink", value: "#ec4899", className: "bg-pink-500" },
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
