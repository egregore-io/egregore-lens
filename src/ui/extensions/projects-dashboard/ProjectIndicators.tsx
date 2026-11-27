import type { MouseEventHandler } from "react";
import type { LucideIcon } from "lucide-react";
import { Chip } from "@/ui/design/patterns";
import { IconButton } from "@/ui/design/primitives";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import "./ProjectIndicators.css";

export function ProjectCount({ value, label, Icon, tone, partial = false, className = "" }: {
  value: number | null; label: string; Icon: LucideIcon; tone?: "working" | "needs" | "blocked" | "review"; partial?: boolean; className?: string;
}) {
  const display = value === null || (partial && !value) ? "–" : String(value) + (partial ? "+" : "");
  const description = display === "–" ? `${label} unavailable` : `${display} ${label}`;
  return <Chip className={`project-indicator-count ${className}`} data-tone={value ? tone : undefined}
    title={description} aria-label={description}>
    <Icon size={14} aria-hidden="true" />{display}
  </Chip>;
}

export function ProjectManagerAvatar({ name, projectName, compact = false, onOpen, unavailableTitle }: {
  name: string; projectName: string; compact?: boolean; onOpen?: MouseEventHandler<HTMLButtonElement>; unavailableTitle?: string;
}) {
  const label = `Chat with ${name}, project manager of ${projectName}`;
  return <IconButton className="project-manager-avatar" variant="ghost" size={compact ? "icon-xs" : "icon-sm"}
    onClick={onOpen} disabled={!onOpen} title={onOpen ? label : unavailableTitle ?? label} aria-label={label}>
    <Identicon seed={name} />
    {!compact && <Chip asChild><small aria-hidden="true">PM</small></Chip>}
  </IconButton>;
}
