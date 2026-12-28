import { useSyncExternalStore, type ComponentType } from "react";
import { hmrCanReplaceRegistrations, warnHmrReplacement } from "@/lib/hmrRegistry";

export type ProfileSectionContribution = Readonly<{
  id: string;
  owner: `plugin:${string}`;
  order?: number;
  Render: ComponentType;
}>;

const sections = new Map<string, ProfileSectionContribution>();
const listeners = new Set<() => void>();
let snapshot: readonly ProfileSectionContribution[] = [];

function publish(): void {
  snapshot = [...sections.values()].sort(
    (left, right) => (left.order ?? 100) - (right.order ?? 100),
  );
  for (const listener of listeners) {
    listener();
  }
}

export function registerProfileSection(
  contribution: ProfileSectionContribution,
): () => void {
  if (sections.has(contribution.id)) {
    if (!hmrCanReplaceRegistrations()) {
      sections.delete(contribution.id);
    } else {
      warnHmrReplacement("profile-section", contribution.id);
    }
  }
  sections.set(contribution.id, contribution);
  publish();
  return () => unregisterProfileSection(contribution.id);
}

export function unregisterProfileSection(id: string): void {
  if (sections.delete(id)) publish();
}

export function listProfileSections(): readonly ProfileSectionContribution[] {
  return snapshot;
}

export function subscribeProfileSections(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useProfileSections(): readonly ProfileSectionContribution[] {
  return useSyncExternalStore(
    subscribeProfileSections,
    () => snapshot,
    () => snapshot,
  );
}
