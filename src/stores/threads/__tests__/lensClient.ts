// One Lens client on the stand-in store: its own identity, visit, Board
// registration and computer.
import manifest from "../../../../plugins/lens.action-board/lens-plugin.json";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { fileReview } from "@/runtime/implementations/fileReview";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import type { FileHost } from "../fileDiscussions";
import { sharedDiscussions, type FormerComments } from "../sharedDiscussions";
import type { OwnerBoard } from "../boardOwner";
import type { guardedStore } from "./guardedStore";

export const link = { id: "link", project_id: "p1", kind: "nexus-agent", source: "http://gateway", target_id: "agent-1" };
type Ticket = Awaited<ReturnType<OwnerBoard["get"]>>;
const text = new TextEncoder();

/** A computer's files and the projects whose folders hold them. */
export function computer(contents: Record<string, string> = {}) {
  let inode = 0;
  const files = new Map(Object.entries(contents).map(([path, body]) => [path, { body, changed: 1n, inode: ++inode }]));
  const projects = new Map([["p1", { name: "Project One", folder: "/work/one" as string | null }], ["p2", { name: "Project Two", folder: "/work/two" }]]);
  const listeners = new Set<() => void>();
  const links = new Map<string, string>();
  let changes = 1n;
  let reads = 0;
  const changed = () => listeners.forEach(run => run());
  const host: FileHost = {
    dataHome: "/home/lens",
    async realpath(path) {
      for (const [link, target] of links) if (path === link || path.startsWith(link + "/")) return host.realpath(target + path.slice(link.length));
      const folders = [...projects.values()].flatMap(({ folder }) => folder ?? []);
      if (path === "/" || [...files.keys(), ...folders].some(known => known === path || known.startsWith(path + "/"))) return path;
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    },
    isPage: path => path.startsWith("/home/lens/projects/") && path.endsWith(".md"),
    async stat(path) {
      const file = files.get(path);
      return file ? { size: text.encode(file.body).length, mtimeNs: file.changed, identity: file.inode + ":" + file.changed } : null;
    },
    read: async (path, max) => files.has(path) ? text.encode(files.get(path)!.body).slice(0, max) : null,
    onProjectsChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return {
    host, projects, links, reads: () => reads,
    list: async () => { reads++; return { projects: [...projects].map(([id, { name }]) => ({ id, name })) }; },
    get: async (id: string) => {
      reads++;
      const { folder } = projects.get(id)!;
      return {
        project: { id }, runtime_links: id === "p1" ? [link as unknown as ProjectRuntimeLink] : [],
        resources: folder ? [{ project_id: id, kind: "folder", path: folder, role: null, metadata: {} }] : [],
      } as never;
    },
    write(path: string, body: string) { files.set(path, { body, changed: ++changes, inode: files.get(path)?.inode ?? ++inode }); },
    /** Saved as most programs do it: a new file takes the place of the old one. */
    replace(path: string, body: string) { files.set(path, { body, changed: ++changes, inode: ++inode }); },
    remove(path: string) { files.delete(path); },
    rename(path: string, next: string) {
      const target = links.get(path);
      if (target !== undefined) {
        links.delete(path);
        links.set(next, target);
        return { status: "renamed", path: next, message: null };
      }
      if (files.has(next)) return { status: "exists", path, message: "taken" };
      files.set(next, files.get(path)!);
      files.delete(path);
      return { status: "renamed", path: next, message: null };
    },
    /** Another folder belongs to the project, or none. */
    folder(id: string, folder: string | null) { projects.set(id, { ...projects.get(id)!, folder }); changed(); },
    forget(id: string) { projects.delete(id); changed(); },
  };
}

export function lensClient(store: ReturnType<typeof guardedStore>, identity: string, {
  visit = () => 1, machine = computer(), former = { review: fileReview }, ticket = item => item,
}: { ticket?: (item: Ticket) => Ticket; visit?: () => number | null; machine?: ReturnType<typeof computer>; former?: FormerComments } = {}) {
  const listeners = new Set<() => void>();
  const visits = new Set<() => void>();
  const board = { manifest: { ...manifest } as { id: string; uses?: string[] } | undefined, extension: {}, revision: 1 };
  const { get, list, listColumns, listDecisions, getDecision } = domainActionItemsRuntime();
  const shared = sharedDiscussions({
    visit, onVisitChange(listener) { visits.add(listener); return () => { visits.delete(listener); }; }, board: { get: async id => ticket(await get!(id)), list: async () => ({ items: (await list()).items.map(ticket) }), listColumns, listDecisions, getDecision: id => getDecision!(id) },
    registry: {
      manifest: () => board.manifest, extension: () => board.extension, disabled: () => false, revision: () => board.revision,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    },
    projects: { list: machine.list, get: machine.get }, files: machine.host,
    connect: () => store.client(identity),
    onBoardChange(listener) {
      const changed = (event: Event) => listener((event as CustomEvent<{ id?: string }>).detail?.id ?? null);
      window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, changed);
      return () => window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, changed);
    },
  }, former);
  return {
    board, machine, comments: shared.comments, port: createRuntimeCommentsPort(shared.comments),
    records: shared.records, owned: shared.owned, moved: shared.moved, rename: shared.renaming(async (path: string, name: string) => machine.rename(path, path.replace(/[^/]+$/, name))),
    /** Says that `visit` answers differently now. */
    visited() { visits.forEach(run => run()); },
    register(next: () => void) {
      next();
      board.revision++;
      listeners.forEach(run => run());
    },
  };
}
