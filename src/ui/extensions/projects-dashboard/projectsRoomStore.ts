import { useLayoutEffect, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import type { ProjectMeta } from "@/ports";
import type { ProjectsHomeCardRow } from "./ProjectsHomeCards";

type Choice = { value: string; choose(key: string): void; labels: Readonly<Record<string, string>> };

/** The one list of the Projects Center. The rail shows it, or a menu on the page while the rail does not. */
export type ProjectsRoomList = {
  /** The rail has drawn the list. */
  drawn(list: HTMLElement): void;
  search: { query: string; set(query: string): void; keys(event: KeyboardEvent<HTMLInputElement>): void; refresh(): void; refreshing: boolean };
  filter: Choice & { all: string; totals: Readonly<Record<string, string | number>>; clear(): void };
  sort: Choice;
  /** There are projects, whether they fit what is looked for or not. */
  any: boolean;
  /** Those that fit, in their order. */
  shown: readonly ProjectsHomeCardRow[];
  archived: readonly ProjectMeta[];
  loading: boolean;
  /** The chosen project; null is Today. */
  page: string | null;
  choose(project: string | null): void;
  restore(project: ProjectMeta): Promise<unknown> | void;
  /** Today in one sentence, and how much waits there. */
  sentence: string;
  matters: number;
  status: ReactNode;
  now: number;
};

const rooms = new Map<string, ProjectsRoomList>();
const lists = new Map<string, number>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const projectsRoomOf = (paneId: string | null) => (paneId && rooms.get(paneId)) || null;

/** The page says what its list holds. It never listens to this itself. */
export function usePublishProjectsRoom(paneId: string, room: ProjectsRoomList) {
  useLayoutEffect(() => {
    rooms.set(paneId, room);
    notify();
  });
  useLayoutEffect(() => () => {
    rooms.delete(paneId);
    notify();
  }, [paneId]);
}

export function useProjectsRoom(paneId: string | null) {
  const read = () => projectsRoomOf(paneId);
  return useSyncExternalStore(subscribe, read, read);
}

/** This place shows the page's list, so the page needs no way of its own to it. */
export function useShowsProjectsRoom(paneId: string | null) {
  // Before anything is painted: the page's title never shows a menu that goes away again.
  useLayoutEffect(() => {
    if (!paneId) return;
    const count = (by: number) => { lists.set(paneId, (lists.get(paneId) ?? 0) + by); notify(); };
    count(1);
    return () => count(-1);
  }, [paneId]);
}

export function useProjectsRoomShown(paneId: string) {
  const read = () => (lists.get(paneId) ?? 0) > 0;
  return useSyncExternalStore(subscribe, read, read);
}
