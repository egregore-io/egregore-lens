import { humanProjectName } from "@/lib/humanLabels";
import { fileIdentities, watchFirst, type FileReference } from "@/files/identity";
import { locationKey, resolveFileLocation, windowsPath } from "@/files/location";
import type { CommentFileSeen } from "@/runtime/types/comments";
import { describeFile, describeMark } from "@/threads/commentMessage";
import type { ThreadAuthority } from "@/threads/commands";
import { fileThreadOwner, type FileOwnerSource } from "@/threads/fileOwner";
import { LensStoreError, type LensStoreTransport } from "@/threads/storage/transport";

type Projects = Omit<FileOwnerSource["projects"], "list"> & {
  list(): Promise<{ projects: { id: string; name?: string }[] }>;
};
type Stat = {
  size: number; mtimeNs: bigint;
  /** Device, inode and change time: another one after every write. */
  identity: string;
};
type Owner = Awaited<ReturnType<ThreadAuthority["resolve"]>>;

/** The computer's own files, for the host only. */
export type FileHost = {
  dataHome: string;
  /**
   * The place behind links, of a deleted file too: `localFileLocation` in the
   * process that has the files. An error without its `code` (Lens's window
   * bridge drops it) is refused, not looked for elsewhere.
   */
  realpath(path: string): Promise<string>;
  /** A page of a project's own folder, not any Markdown file. */
  isPage(path: string): boolean;
  stat(path: string): Promise<Stat | null>;
  read(path: string, maxBytes: number): Promise<Uint8Array | null>;
  /** A project, or a folder linked to one, was added, changed or removed. */
  onProjectsChange(listener: () => void): () => void;
};

/** `target`: the file behind any links. */
type Found = CommentFileSeen & { target: string };

const PROJECTS_MS = 30_000;
const CAPTURE_BYTES = 2 * 1024 * 1024;
const RETRY_MS = 2000;
const RETRY_MAX_MS = 60_000;

const selectionChanged = () => new LensStoreError("selection_changed", "The file changed since the text was selected");
export const fileMoved = () => new LensStoreError("file_moved", "The file is no longer at this place");

/** What was selected in a file. */
type Selection = {
  range: { startLine: number; endLine: number; startColumn?: number; endColumn?: number };
  quote: string;
};

/** The selected words stand where they were selected: at those columns, or within those whole lines. */
function stillThere(bytes: Uint8Array, { range, quote }: Selection): boolean {
  const { startLine, endLine, startColumn, endColumn } = range;
  const all = new TextDecoder().decode(bytes).split(/\r\n|\r|\n/);
  if (endLine > all.length) return false;
  const lines = all.slice(startLine - 1, endLine);
  const words = quote.replace(/\r\n?/g, "\n");
  if (startColumn === undefined || endColumn === undefined) return lines.join("\n").includes(words);
  if (startColumn > lines[0].length || endColumn > lines[lines.length - 1].length) return false;
  lines[lines.length - 1] = lines[lines.length - 1].slice(0, endColumn);
  lines[0] = lines[0].slice(startColumn);
  return lines.join("\n") === words;
}

async function sha256(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return "sha256:" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

const sameFile = (a: CommentFileSeen | undefined, b: CommentFileSeen) =>
  !!a && a.file_id === b.file_id && a.project_id === b.project_id;

/** Finds the project of a file on every check, so one answer serves until one changes, half a minute at most. */
function recentProjects(projects: Projects) {
  type View = { at: number; list: ReturnType<Projects["list"]>; details: Map<string, ReturnType<Projects["get"]>> };
  let view: View | undefined;
  function current() {
    if (!view || Date.now() - view.at > PROJECTS_MS) {
      const next: View = view = { at: Date.now(), list: projects.list(), details: new Map() };
      next.list.catch(() => { if (view === next) view = undefined; });
    }
    return view;
  }
  return {
    forget() { view = undefined; },
    list: () => current().list,
    get(id: string) {
      const now = current();
      let detail = now.details.get(id);
      if (!detail) {
        now.details.set(id, detail = projects.get(id));
        detail.catch(() => { if (view === now) view = undefined; });
      }
      return detail;
    },
  };
}

/**
 * Files and their discussions, for one visit. A screen names a file by where it
 * shows it. This finds the file's ID there each time, and nothing else keeps a path as a key.
 * A link and the file behind it are one file: every place here is the resolved one.
 * `renames` counts, over all visits, how often Lens itself put another file at a place,
 * or took one away. Without an ID the store cannot tell.
 */
export function fileDiscussions(connection: LensStoreTransport, all: Projects, files: FileHost, generation: () => number | null,
  renames = new Map<string, number>()) {
  const visit = generation();
  // Every write here waits for the disk or the store first, and the visit can end meanwhile.
  const store: LensStoreTransport = {
    ...connection,
    async batch(request) {
      if (visit === null || generation() !== visit) throw new LensStoreError("conflict", "Lens source changed");
      return connection.batch(request);
    },
  };
  const identities = fileIdentities(store);
  const projects = recentProjects(all);
  const source: FileOwnerSource = { projects, dataHome: files.dataHome, realpath: files.realpath, generation };
  /** Where each ID was last found. */
  const refs = new Map<string, Omit<FileReference, "fileId">>();
  /** What this place showed last, to notice that its comments stayed with another project. */
  const seen = new Map<string, FileReference>();
  const earlier = new Map<string, { fileId: string; projectId: string }>();
  const renamesOf = (place: string) => renames.get(locationKey(place)) ?? 0;

  /** Where the comments of a file are, a deleted one too. Never to read it. */
  const resolved = (path: string) => resolveFileLocation(path, files.realpath);

  async function lookup(path: string) {
    const { projectId } = await fileThreadOwner(source, path);
    const ref = await identities.lookup({ projectId, path });
    if (ref) refs.set(ref.fileId, { projectId: ref.projectId, path: ref.path });
    return { projectId, ref };
  }

  async function find(shown: string): Promise<Found> {
    const path = await resolved(shown);
    const { projectId, ref } = await lookup(path);
    const place = locationKey(path);
    const before = seen.get(place);
    if (before && before.projectId !== null && before.projectId !== projectId && before.fileId !== ref?.fileId) {
      earlier.set(place, { fileId: before.fileId, projectId: before.projectId });
    }
    if (ref) seen.set(place, ref);
    const kept = earlier.get(place);
    if (kept && kept.fileId === ref?.fileId) earlier.delete(place);
    // Without the project there is no hint that there was something.
    const home = kept && kept.fileId !== ref?.fileId
      ? (await projects.list()).projects.find(({ id }) => id === kept.projectId) : undefined;
    return {
      path: shown, target: path, project_id: projectId, file_id: ref?.fileId ?? null, renames: renamesOf(path),
      ...(kept && home ? { earlier: { file_id: kept.fileId, project_id: home.id, project_name: humanProjectName(home.name, home.id) } } : {}),
    };
  }

  /** A file that nobody opened in this visit: its discussion says in which project it was kept. */
  async function known(fileId: string, projectId: string | null) {
    if (refs.has(fileId)) return;
    const here = await identities.locate({ fileId, projectId });
    if (!here) throw new LensStoreError("not_found", "Discussion not found");
    refs.set(fileId, { projectId: here.projectId, path: here.path });
  }

  async function located(fileId: string): Promise<FileReference> {
    const known = refs.get(fileId);
    if (!known) throw new LensStoreError("not_found", "Discussion not found");
    const here = await identities.locate({ fileId, projectId: known.projectId });
    if (here) {
      refs.set(fileId, { projectId: here.projectId, path: here.path });
      return here;
    }
    // Another client may have given an unscoped file to the project it is in now.
    const { ref } = await lookup(known.path);
    if (ref?.fileId !== fileId) throw fileMoved();
    return ref;
  }

  /**
   * The file that a part was captured from. Its stored discussion names it by ID.
   * A new capture names it inside its project's folder.
   */
  async function range({ fileId, projectId, path }: { fileId?: string; projectId?: string; path: string }): Promise<Found> {
    if (fileId !== undefined) {
      const project = projectId ?? null;
      const here = await identities.locate({ fileId, projectId: project });
      if (!here) throw fileMoved();
      refs.set(fileId, { projectId: project, path: here.path });
      return { path, target: here.path, project_id: project, file_id: fileId, renames: renamesOf(here.path) };
    }
    if (projectId === undefined) throw new LensStoreError("not_found", "The file's project is not known");
    const { resources } = await projects.get(projectId);
    const places = new Map<string, Found>();
    for (const { kind, path: folder } of resources) {
      if ((kind !== "repo" && kind !== "folder") || !folder) continue;
      const found = await find(folder.replace(/[\\/]+$/, "") + "/" + path);
      if (found.project_id === projectId && (found.file_id !== null || await files.stat(found.target))) places.set(locationKey(found.target), found);
    }
    const [found] = places.values();
    // Two folders of one project can hold the same relative path.
    if (!found || places.size > 1) throw fileMoved();
    return found;
  }

  const base = (fileId: string, kind: "file" | "file_range" | "file_mark" = "file") =>
    ({ subject: "file:" + fileId, kind, key: fileId, subjectRef: null, closedReason: null,
      describe: kind === "file_mark" ? describeMark : describeFile });

  /** The owner of a file that has an ID. */
  async function owner(fileId: string, kind: "file" | "file_range" | "file_mark", forFile: boolean): Promise<Owner> {
    const here = await located(fileId);
    const held = await fileThreadOwner(source, here.path, here.projectId);
    if (here.projectId !== null && held.projectId !== here.projectId) throw fileMoved();
    return {
      ...base(fileId, kind), path: here.path, projectId: here.projectId, physicalProjectId: held.physicalProjectId,
      observation: {
        page: files.isPage(here.path), stat: () => files.stat(here.path), read: max => files.read(here.path, max),
      },
      async assertCurrent() {
        await held.assertCurrent();
        const now = await identities.locate({ fileId, projectId: here.projectId });
        // An answer goes to its discussion wherever the file is. What was read
        // from the file belongs to the place it was read at.
        if (!now || (forFile && now.path !== here.path)) throw fileMoved();
      },
    };
  }

  /**
   * One new discussion on one file: the same place behind links, the same project
   * and the same ID, at the first look, at every later attempt and just before
   * the write. No ID yet may become the first one. A file that is saved, in place
   * or by another file that takes its place, stays that file.
   * `shown` is what the person's list was read for. A null project and a null ID
   * in it say that there was none.
   * `selection`: the part it is about, which must still stand there.
   * `atRevision`: it names a commit. The file may exist only there, as on a branch that is checked out elsewhere.
   */
  function opening(where: () => Promise<Found>, shown: { id?: string | null; target?: string; project?: string | null; renames?: number }, selection?: Selection, atRevision = false) {
    let pin: { target: string; project_id: string | null; file_id: string | null; renames: number; written: string; content?: string } | undefined;

    async function content(target: string, size: number) {
      const bytes = size > CAPTURE_BYTES ? null : await files.read(target, CAPTURE_BYTES);
      if (!bytes) throw new LensStoreError("unsupported", "This file is too large to comment on a part of it");
      if (!stillThere(bytes, selection!)) throw selectionChanged();
      return sha256(bytes);
    }

    async function look() {
      const { target, project_id, file_id } = await where();
      const count = renamesOf(target);
      const before = pin ? { ...pin, project: pin.project_id, id: pin.file_id } : shown;
      if ((before.target !== undefined && locationKey(before.target) !== locationKey(target))
        || (before.project !== undefined && before.project !== project_id)
        || (before.id !== undefined && before.id !== null && before.id !== file_id)
        || (before.renames !== undefined && before.renames !== count)
        // The place that an ID names may have become a link.
        || await resolved(target) !== target) throw fileMoved();
      const stat = await files.stat(target);
      if (!stat && !atRevision) throw fileMoved();
      return pin = { target, project_id, file_id, renames: count, written: stat?.identity ?? "", ...(selection ? { content: await content(target, stat?.size ?? 0) } : {}) };
    }
    /** What was read from the file is what it holds now. If it was saved since the last look, the attempt starts over. */
    async function confirm() {
      const before = pin;
      const now = await look();
      if (before && (now.written !== before.written || now.content !== before.content)) {
        throw new LensStoreError("stale_revision", "The file was written meanwhile");
      }
      return now;
    }
    return {
      look,
      /** The storage for this write alone. */
      store: {
        ...store,
        async batch(request) {
          await confirm();
          return store.batch(request);
        },
      } satisfies LensStoreTransport,
      async owner(fileId: string, kind: "file" | "file_range"): Promise<Owner> {
        const { target, project_id, file_id } = await confirm();
        if (file_id !== null && file_id !== fileId) throw fileMoved();
        const held = await fileThreadOwner(source, target);
        const stat = kind === "file" ? await files.stat(target) : null;
        return {
          ...base(fileId, kind), path: target, projectId: project_id, assertCurrent: held.assertCurrent,
          ...(stat ? {
            file: { page: files.isPage(target), bytes: stat.size > CAPTURE_BYTES ? null : await files.read(target, CAPTURE_BYTES) },
          } : kind === "file" && atRevision ? { file: { page: files.isPage(target), bytes: null } } : {}),
        };
      },
    };
  }

  /** The owner of comments that stayed with a project the file has left. To read only. */
  async function stayed(fileId: string, projectId: string): Promise<Owner> {
    async function assertCurrent() {
      if (!(await projects.list()).projects.some(({ id }) => id === projectId)) {
        throw new LensStoreError("not_found", "Discussion not found");
      }
    }
    await assertCurrent();
    return { ...base(fileId), detached: true, projectId, assertCurrent };
  }

  const follows = new Set<{ place: string | null; changed: () => void }>();
  function nudge(...targets: string[]) {
    const places = targets.map(locationKey);
    for (const { place, changed } of [...follows]) if (place === null || places.includes(place)) changed();
  }
  const leaveProjects = files.onProjectsChange(() => {
    projects.forget();
    for (const { changed } of [...follows]) changed();
  });

  /**
   * Calls back whenever the discussions of the file at this place may have changed,
   * its first one included. `watch` follows a file that has an ID.
   */
  function follow(where: () => Promise<Found>, invalidate: () => void, watch: (fileId: string, changed: () => void) => () => void) {
    let live = true;
    let shown: Found | undefined;
    let turn = 0;
    let delay = RETRY_MS;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    async function run() {
      const mine = ++turn;
      clearTimeout(retry);
      let file: Found;
      try {
        file = await where();
      } catch {
        if (!live || mine !== turn) return;
        // The panel's own read says why. Ask again, less and less often.
        if (delay === RETRY_MS) invalidate();
        retry = setTimeout(run, delay);
        delay = Math.min(RETRY_MAX_MS, delay * 2);
        return;
      }
      if (!live || mine !== turn) return;
      delay = RETRY_MS;
      own.place = locationKey(file.target);
      if (sameFile(shown, file) && shown?.target === file.target) return;
      const first = !shown;
      shown = file;
      stop();
      stop = file.file_id !== null ? watch(file.file_id, changed)
        : watchFirst(store, { projectId: file.project_id, path: file.target }, () => { shown = undefined; changed(); });
      if (!first) invalidate();
    }
    function changed() {
      if (!live) return;
      invalidate();
      void run();
    }
    const own = { place: null as string | null, changed };
    follows.add(own);
    void run();
    return () => {
      live = false;
      clearTimeout(retry);
      stop();
      follows.delete(own);
    };
  }

  /** Follows a rename that Lens itself did, once it succeeded. `from` is what `lookup` gave before it. */
  async function renamed(from: FileReference, { path, projectId, there }: Awaited<ReturnType<typeof renamedPlace>>) {
    const { fileId } = from;
    // Another file may have taken the new place since the rename. A file that was only saved keeps it.
    const now = await renamedPlace(path);
    if (now.path !== path || now.projectId !== projectId || (now.there !== there && now.there !== fileId)
      || !await files.stat(path)) throw fileMoved();
    const to = { projectId, path };
    let moved: FileReference | null;
    try {
      moved = await identities.confirmMove({ fileId, from: { projectId: from.projectId, path: from.path }, to });
    } catch (error) {
      // The answer may be lost although the move is stored.
      moved = await identities.locate({ fileId, projectId }).catch(() => null);
      if (moved?.path !== path) throw error;
    }
    seen.delete(locationKey(from.path));
    if (moved) refs.set(fileId, { projectId: moved.projectId, path: moved.path });
    else if (from.projectId !== null) earlier.set(locationKey(path), { fileId, projectId: from.projectId });
    nudge(from.path, path);
  }

  /** `there`: the file whose comments were kept at this place, usually none. */
  async function renamedPlace(shown: string) {
    const path = await resolved(shown);
    const { projectId } = await fileThreadOwner(source, path);
    return { path, projectId, there: (await identities.lookup({ projectId, path }))?.fileId ?? null };
  }

  /** Where a renamed file is now, once for every attempt to say so. Null when only a link to it got another name. */
  async function renamedTo(from: FileReference, shown: string) {
    if (await resolved(shown) === from.path) return null;
    projects.forget();
    return renamedPlace(shown);
  }

  /** The place itself, also when a link stands there: only the folders above it are resolved. */
  async function entry(shown: string) {
    const windows = windowsPath(shown);
    const cut = Math.max(shown.lastIndexOf("/"), windows ? shown.lastIndexOf("\\") : -1);
    const top = cut === 0 || (windows && cut === 2);
    const folder = await resolved(shown.slice(0, top ? cut + 1 : cut));
    return folder.replace(/[\\/]$/, "") + "/" + shown.slice(cut + 1);
  }
  const isLink = async (shown: string) => locationKey(await entry(shown)) !== locationKey(await resolved(shown));

  /** Lens renamed what stood at one place to the other. */
  function renamedHere(...places: string[]) {
    for (const place of places) renames.set(locationKey(place), renamesOf(place) + 1);
  }

  /** The file that Lens renamed away from here, if it got its first comment meanwhile. Null when it got none. */
  async function leftBehind(shown: string) {
    const path = await resolved(shown);
    const { ref } = await lookup(path);
    // A file that is there again may be the one with the comment.
    if (ref && await files.stat(path)) throw fileMoved();
    return ref;
  }

  return {
    renamedTo, leftBehind, entry, isLink, renamedHere, find, range, known, owner, opening, stayed, follow, nudge, renamed,
    reference: async (path: string) => (await lookup(await resolved(path))).ref,
    /** A review said where its file is. What was found since then counts more. */
    remember({ fileId, projectId, path }: FileReference) {
      if (!refs.has(fileId)) refs.set(fileId, { projectId, path });
    },
    /** Where a file is, once one of its discussions was found. */
    place: (fileId: string) => refs.get(fileId)?.path,
    /** A first discussion gave the file its ID, or an unscoped one its project. */
    opened(fileId: string, ref: Omit<FileReference, "fileId">) {
      refs.set(fileId, ref);
      nudge(ref.path);
    },
    end: leaveProjects,
  };
}
