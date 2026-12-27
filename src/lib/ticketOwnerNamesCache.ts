import { useMemo, useSyncExternalStore } from "react";
import { lensRuntimeVisit } from "@/runtime";
import {
  resolveRegisteredOwnerLabel,
  ticketOwnerDisplay,
  type TicketOwnerChoice,
  type TicketOwnerDisplay,
} from "./ticketOwnerDisplay";

const names = new Map<string, readonly TicketOwnerChoice[]>();
const listeners = new Set<() => void>();
let revision = 0;

function keyOf(projectId: string): string {
  return `${lensRuntimeVisit()}\u0000${projectId}`;
}

export function publishTicketOwnerNames(projectId: string, owners: readonly TicketOwnerChoice[]): void {
  const key = keyOf(projectId);
  const before = names.get(key);
  if (before && JSON.stringify(before) === JSON.stringify(owners)) return;
  names.set(key, owners);
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function allVisitOwners(): readonly TicketOwnerChoice[] | null {
  const prefix = `${lensRuntimeVisit()}\u0000`;
  const combined: TicketOwnerChoice[] = [];
  let foundProject = false;
  for (const [key, list] of names) {
    if (!key.startsWith(prefix)) continue;
    foundProject = true;
    for (const entry of list) combined.push(entry);
  }
  return foundProject ? combined : null;
}

/** How an owner reads in a project: `(projectId, assignee id) → name, hover text, unknown`. */
export function useTicketOwnerDisplay(): (projectId: string | null | undefined, id: string) => TicketOwnerDisplay {
  const seen = useSyncExternalStore(subscribe, () => revision, () => revision);
  return useMemo(
    () => (projectId, id) => {
      if (projectId) {
        const scoped = names.get(keyOf(projectId)) ?? null;
        if (resolveRegisteredOwnerLabel(scoped, id)) {
          return ticketOwnerDisplay(scoped, id);
        }
        const fallback = allVisitOwners();
        if (fallback && resolveRegisteredOwnerLabel(fallback, id)) {
          return ticketOwnerDisplay(fallback, id);
        }
        const primary = ticketOwnerDisplay(scoped, id);
        if (!primary.unknown) return primary;
        if (fallback) {
          const crossProject = ticketOwnerDisplay(fallback, id);
          if (!crossProject.unknown) return crossProject;
        }
        return primary;
      }
      return ticketOwnerDisplay(allVisitOwners() ?? [], id);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [seen],
  );
}
