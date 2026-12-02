import type { CSSProperties } from "react";
import {
  BookOpen,
  Bot,
  Code,
  Compass,
  Gauge,
  GitMerge,
  Layers,
  Layout,
  Palette,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Tag,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";

export type JobRoleColorToken =
  | "amber"
  | "pink"
  | "blue"
  | "indigo"
  | "purple"
  | "green"
  | "orange"
  | "red"
  | "neutral";

export type JobRoleIconId =
  | "compass"
  | "palette"
  | "server"
  | "layout"
  | "shield-check"
  | "gauge"
  | "git-merge"
  | "search"
  | "sparkles"
  | "wrench"
  | "terminal"
  | "code"
  | "bot"
  | "book-open"
  | "layers"
  | "tag";

export type JobRoleColorDef = Readonly<{
  id: JobRoleColorToken;
  label: string;
  token: string;
  className: string;
}>;

export type JobRoleIconDef = Readonly<{
  id: JobRoleIconId;
  label: string;
  Icon: LucideIcon;
}>;

export const JOB_ROLE_COLORS: readonly JobRoleColorDef[] = [
  { id: "amber", label: "Amber", token: "var(--lens-project-amber)", className: "lens-job-role-tone--amber" },
  { id: "pink", label: "Pink", token: "var(--lens-project-pink)", className: "lens-job-role-tone--pink" },
  { id: "blue", label: "Blue", token: "var(--lens-project-blue)", className: "lens-job-role-tone--blue" },
  { id: "indigo", label: "Indigo", token: "var(--lens-project-indigo)", className: "lens-job-role-tone--indigo" },
  { id: "purple", label: "Purple", token: "var(--lens-project-purple)", className: "lens-job-role-tone--purple" },
  { id: "green", label: "Green", token: "var(--lens-project-green)", className: "lens-job-role-tone--green" },
  { id: "orange", label: "Orange", token: "var(--lens-project-orange)", className: "lens-job-role-tone--orange" },
  { id: "red", label: "Red", token: "var(--lens-project-red)", className: "lens-job-role-tone--red" },
  { id: "neutral", label: "Neutral", token: "var(--lens-text-muted)", className: "lens-job-role-tone--neutral" },
];

export const JOB_ROLE_ICONS: readonly JobRoleIconDef[] = [
  { id: "compass", label: "Compass", Icon: Compass },
  { id: "palette", label: "Palette", Icon: Palette },
  { id: "server", label: "Server", Icon: Server },
  { id: "layout", label: "Layout", Icon: Layout },
  { id: "shield-check", label: "Shield check", Icon: ShieldCheck },
  { id: "gauge", label: "Gauge", Icon: Gauge },
  { id: "git-merge", label: "Git merge", Icon: GitMerge },
  { id: "search", label: "Search", Icon: Search },
  { id: "sparkles", label: "Sparkles", Icon: Sparkles },
  { id: "wrench", label: "Wrench", Icon: Wrench },
  { id: "terminal", label: "Terminal", Icon: Terminal },
  { id: "code", label: "Code", Icon: Code },
  { id: "bot", label: "Bot", Icon: Bot },
  { id: "book-open", label: "Book open", Icon: BookOpen },
  { id: "layers", label: "Layers", Icon: Layers },
  { id: "tag", label: "Tag", Icon: Tag },
];

const COLOR_MAP = new Map<string, JobRoleColorDef>(
  JOB_ROLE_COLORS.map((item) => [item.id, item]),
);

const ICON_MAP = new Map<string, JobRoleIconDef>(
  JOB_ROLE_ICONS.map((item) => [item.id, item]),
);

const NEUTRAL_COLOR = COLOR_MAP.get("neutral")!;
const TAG_ICON = ICON_MAP.get("tag")!;

export function isJobRoleColorToken(value: unknown): value is JobRoleColorToken {
  return typeof value === "string" && COLOR_MAP.has(value);
}

export function isJobRoleIconId(value: unknown): value is JobRoleIconId {
  return typeof value === "string" && ICON_MAP.has(value);
}

export function jobRoleColorDef(
  color: JobRoleColorToken | string | null | undefined,
): JobRoleColorDef {
  return (color && COLOR_MAP.get(color)) || NEUTRAL_COLOR;
}

export function jobRoleColorVar(
  color: JobRoleColorToken | string | null | undefined,
): string {
  return jobRoleColorDef(color).token;
}

export function jobRoleColorClass(
  color: JobRoleColorToken | string | null | undefined,
): string {
  return jobRoleColorDef(color).className;
}

export function JobRoleIcon({
  icon,
  size = 13,
  className,
  style,
}: {
  icon: JobRoleIconId | string | null | undefined;
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  const Icon = ((icon && ICON_MAP.get(icon)) || TAG_ICON).Icon;
  return (
    <Icon
      size={size}
      strokeWidth={1.85}
      aria-hidden="true"
      className={className}
      style={style}
    />
  );
}
