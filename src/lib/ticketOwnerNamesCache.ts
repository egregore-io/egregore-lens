import { useMemo, useSyncExternalStore } from "react";
import { lensRuntimeVisit } from "@/runtime";
import {
  resolveRegisteredOwnerLabel,
  ticketOwnerDisplay,
  type TicketOwnerChoice,
  type TicketOwnerDisplay,
} from "./ticketOwnerDisplay";

const agentNames = new Map<string, readonly TicketOwnerChoice[]>();
const peopleNames = new Map<string, readonly TicketOwnerChoice[]>();
const listeners = new Set<() => void>();
let revision = 0;

function keyOf(projectId: string): string {
  return `${lensRuntimeVisit()}\u0000${projectId}`;
}

export function publishTicketOwnerNames(projectId: string, owners: readonly TicketOwnerChoice[]): void {
  const key = keyOf(projectId);
  const before = agentNames.get(key);
  if (before && JSON.stringify(before) === JSON.stringify(owners)) return;
  agentNames.set(key, owners);
  revision += 1;
  for (const listener of listeners) listener();
}

export function publishProjectPeopleNames(projectId: string, people: readonly TicketOwnerChoice[]): void {
  const key = keyOf(projectId);
  const before = peopleNames.get(key);
  if (before && JSON.stringify(before) === JSON.stringify(people)) return;
  peopleNames.set(key, people);
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function scopedOwners(projectId: string): readonly TicketOwnerChoice[] | null {
  const key = keyOf(projectId);
  const agents = agentNames.get(key);
  const people = peopleNames.get(key);
  if (!agents && !people) return null;
  if (!people?.length) return agents ?? [];
  if (!agents?.length) return people;
  return [...people, ...agents];
}

function allVisitOwners(): readonly TicketOwnerChoice[] | null {
  const prefix = `${lensRuntimeVisit()}\u0000`;
  const combined: TicketOwnerChoice[] = [];
  let foundProject = false;
  for (const map of [peopleNames, agentNames]) {
    for (const [key, list] of map) {
      if (!key.startsWith(prefix)) continue;
      foundProject = true;
      for (const entry of list) combined.push(entry);
    }
  }
  return foundProject ? combined : null;
}

/** How an owner reads in a project: `(projectId, assignee id) → name, hover text, unknown`. */
export function useTicketOwnerDisplay(): (projectId: string | null | undefined, id: string) => TicketOwnerDisplay {
  const seen = useSyncExternalStore(subscribe, () => revision, () => revision);
  return useMemo(
    () => (projectId, id) => {
      if (projectId) {
        const scoped = scopedOwners(projectId);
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
