import { BASE_SKILL, roleSkillFile } from "@/ui/extensions/host";

export function relativeTime(at: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return days === 1 ? "yesterday" : `${days} days ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The starting text of the base skill before anyone saves it. */
export const BASE_SKILL_STARTING_TEXT = `---
name: ${BASE_SKILL}
description: How agents work in a Lens project. Loaded by every agent on boot.
---

# Working in this project

- Your work is tracked on the project's Action Board. Take a card before you start; update it when you stop.
- Decisions go as a question card, never as prose.
- Reply where you were asked: thread, card or DM.
- Plans, specs and reviews go to the project's Nerve Center, not the source tree.
- Full absolute paths when you name a file.
`;

/** The starting text of a role's own skill file before anyone saves it. */
export function roleSkillStartingText(roleId: string, label: string): string {
  return `---
name: ${roleSkillFile(roleId)}
description: What a ${label} does in this project. Preloaded by the role.
---

# You are the ${label}

Describe what this role does in this project.

This role preloads skills. It does not limit what you may do.
`;
}
