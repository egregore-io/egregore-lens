import type { MouseEventHandler } from "react";
import { Chip } from "@/ui/design/patterns";
import { IconButton } from "@/ui/design/primitives";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import "./ProjectIndicators.css";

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
