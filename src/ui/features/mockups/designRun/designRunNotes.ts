// 5.1: a run's notes, read from the review store (C39) per board file. There is no
// second note store: every note is an ordinary review mark on one board's file, so it stays
// bound to that exact revision, screen, state and review version.
import { useCallback, useEffect, useRef, useState } from "react";
import { rereads } from "@/lib/rereads";
import type { SharedRead } from "@/lib/sharedReads";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { commentEntryView } from "@/ports/comments/commentEntries";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useLensRuntimeOptional } from "@/runtime";
import { placeKey } from "@/files/paths";
import { joinReview } from "@/ui/features/explorer/review/sharedReview";
import { unsentReviewIds } from "@/ui/features/explorer/review/sendReviewSnapshot";
import { reviewEntryAuthor } from "@/ui/features/explorer/review/reviewAuthor";
import type { ReviewFile } from "@/runtime/types/reviews";
import { runRevision, type DesignRunManifest, type DesignRunSelection } from "./designRunModel";

export type RunNote = {
  threadId: string;
  path: string;
  /** The project its file belongs to; null for a mock-up in no project. */
  projectId: string | null;
  number: number;
  /** Every board that shows this file (desktop and phone can share one). */
  boards: DesignRunSelection[];
  author: string;
  /** the first entry is a person's (the dock's "Mine"); replies carry their author kind. */
  authorType: "user" | "agent";
  body: string;
  replies: { author: string; authorType: "user" | "agent"; body: string }[];
  /** All of it as it is stored, for the discussion that draws it. */
  comments: readonly CommentEntryView[];
  /** the marked element's own text (the off-screen cue names it). */
  quote: string;
  /** the marked element's review key (Edit element selects it). */
  key?: string | null;
  resolved: boolean;
  closedAt?: number | null;
  sent: boolean;
  /** Its saved comments that nobody has, by entry. */
  unsent?: readonly string[];
  /** The review that it is part of, to send from. */
  file?: ReviewFile;
  version: number;
  /** Where the note's page fractions point (pins on board pictures). */
  rect: [number, number, number, number];
};

/** Notes of the run's board files, in board display order then note number. */
export function runNotes(run: DesignRunManifest, root: string, files: Record<string, ReviewFile>): RunNote[] {
  const notes: RunNote[] = [];
  for (const revisionId of run.order) {
    const rev = runRevision(run, revisionId);
    if (!rev) continue;
    const seen = new Set<string>();
    for (const board of rev.boards) {
      const path = `${root}/${board.entry}`;
      if (seen.has(path)) continue;
      seen.add(path);
      const file = files[path];
      if (!file) continue;
      const boards = rev.boards.filter((b) => b.entry === board.entry)
        .map((b) => ({ revision: rev.id, screen: b.screen, state: b.state, viewport: b.viewport }));
      for (const mark of file.marks) {
        const [first, ...rest] = mark.entries;
        const by = first ? reviewEntryAuthor(first.author) : { author: "", authorType: "user" as const };
        notes.push({
          threadId: mark.thread.id,
          path,
          projectId: file.project_id ?? null,
          number: mark.number,
          boards,
          author: by.author,
          authorType: by.authorType,
          body: first?.body ?? "",
          replies: rest.map((e) => ({ ...reviewEntryAuthor(e.author), body: e.body })),
          comments: mark.entries.map(commentEntryView),
          quote: mark.quote ?? "",
          key: mark.key ?? null,
          resolved: mark.thread.state === "closed",
          closedAt: mark.thread.closed_at,
          sent: mark.sent,
          unsent: unsentReviewIds(mark.entries),
          file,
          version: mark.version,
          rect: mark.rect as [number, number, number, number],
        });
      }
    }
  }
  return notes;
}

/** "C3 / Accounts · Empty" ('s locate link). */
export function noteLocation(run: DesignRunManifest, note: RunNote, prefer: DesignRunSelection): string {
  const board = note.boards.find((b) => b.viewport === prefer.viewport) ?? note.boards[0]!;
  const rev = runRevision(run, board.revision);
  const screen = run.screens.find((s) => s.id === board.screen);
  const state = screen?.states.find((s) => s.id === board.state);
  const showState = screen && screen.states.length > 1 && screen.states[0]?.id !== board.state;
  return `${rev?.label ?? board.revision} / ${screen?.label ?? board.screen}${showState ? ` · ${state?.label ?? board.state}` : ""}`;
}

type TreeNode = { name: string; path: string; is_dir: boolean; children?: TreeNode[] };

/** Every board file of the run, relative to its root (each once). */
export function boardEntries(run: DesignRunManifest): string[] {
  return [...new Set(run.revisions.flatMap((r) => r.boards.map((b) => b.entry)))];
}

/** The tree depth that reaches every board file's folder from the run's root. */
export function boardTreeDepth(entries: string[]): number {
  return Math.max(1, ...entries.map((entry) => entry.split("/").filter(Boolean).length));
}

/**
 * the run's board files that have a `.review.json` sidecar beside them (the review store
 * publishes one per noted file, next to it). Matches by path under the run's root, so it covers a
 * published run's `revisions/` boards and a plain folder's own pages alike, and returns the same
 * `${root}/${entry}` paths the notes are keyed by.
 */
export function reviewedBoards(tree: TreeNode | null | undefined, root: string, entries: string[]): string[] {
  const wanted = new Set(entries);
  const out: string[] = [];
  const walk = (node: TreeNode, rel: string) => {
    if (!node.is_dir) {
      const entry = rel.slice(0, -".review.json".length);
      if (rel.endsWith(".review.json") && wanted.has(entry)) out.push(`${root}/${entry}`);
      return;
    }
    for (const child of node.children ?? []) walk(child, rel ? `${rel}/${child.name}` : child.name);
  };
  if (tree) walk(tree, "");
  return out;
}

/**
 * Every place that a board can be called by, with the path its notes are keyed by. A change names the real file,
 * and the run may have been opened through a link; the tree says where its folder and files really are.
 */
function boardPlaces(tree: TreeNode | undefined, root: string, entries: readonly string[]): Map<string, string> {
  const places = new Map<string, string>();
  for (const entry of entries) {
    const path = `${root}/${entry}`;
    places.set(placeKey(path), path);
    if (tree?.path) places.set(placeKey(`${tree.path}/${entry}`), path);
  }
  const wanted = new Set(entries);
  const walk = (node: TreeNode, rel: string) => {
    if (!node.is_dir && node.path && wanted.has(rel)) places.set(placeKey(node.path), `${root}/${rel}`);
    for (const child of node.children ?? []) walk(child, rel ? `${rel}/${child.name}` : child.name);
  };
  if (tree) walk(tree, "");
  return places;
}

/** The notes on the run's boards, by event. Nothing is asked while the run is not `onScreen`. */
export function useRunNotes(run: DesignRunManifest, root: string, onScreen = true) {
  const runtime = useLensRuntimeOptional();
  const review = runtime?.comments?.review;
  const readTree = runtime?.workspace?.readTree;
  const port = useRuntimeCommentsPort();
  const [files, setFiles] = useState<Record<string, ReviewFile>>({});
  // The boards that have notes, one path a line.
  const [noted, setNoted] = useState("");
  const joined = useRef(new Map<string, SharedRead<ReviewFile>>());
  const generation = useRef(0);
  const places = useRef<Map<string, string> | null>(null);
  // Notes on files that nobody knew yet, while the run's folder was being read.
  const early = useRef<string[]>([]);
  // notes live beside each board's own file. One read of the run's root (always there),
  // deep enough for its board folders; never a `revisions/` folder a plain folder does not have.
  const entries = boardEntries(run).join("\n");
  const find = useCallback(async () => {
    if (!review || !readTree || !entries) {
      places.current = new Map();
      return;
    }
    const mine = ++generation.current;
    const list = entries.split("\n");
    const tree = await readTree(root, { maxDepth: boardTreeDepth(list) }).catch(() => null);
    if (mine !== generation.current) return;
    const folder = (tree as { root?: TreeNode } | null)?.root;
    const known = places.current = boardPlaces(folder, root, list);
    const found = [...reviewedBoards(folder, root, list), ...early.current.flatMap((path) => known.get(placeKey(path)) ?? [])];
    early.current = [];
    setNoted((now) => [...new Set([...now.split("\n").filter((path) => list.some((entry) => path === `${root}/${entry}`)), ...found])].join("\n"));
  }, [review, readTree, root, entries]);
  useEffect(() => {
    if (!onScreen) return;
    places.current = null;
    early.current = [];
    void find();
    const finding = rereads(find);
    const stop = port?.subscribe((event) => {
      if (event.subjectKind === null) finding.again();
      if (event.subjectKind !== "file_mark" || !event.subjectKey) return;
      if (!places.current) {
        early.current.push(event.subjectKey);
        return;
      }
      // The first note of a board: its copy may not lie beside the board yet.
      const path = places.current.get(placeKey(event.subjectKey));
      if (path) setNoted((now) => now.split("\n").includes(path) ? now : [now, path].filter(Boolean).join("\n"));
    });
    return () => {
      generation.current++;
      finding.end();
      stop?.();
    };
  }, [find, onScreen, port, entries, root, run.generation]);
  useEffect(() => {
    if (!review || !onScreen || !noted) return;
    const now = joined.current;
    for (const path of noted.split("\n")) {
      now.set(path, joinReview(review, port, path, (answer) => setFiles(({ [path]: before, ...others }) =>
        "value" in answer ? { ...others, [path]: answer.value } : others)));
    }
    return () => {
      for (const read of now.values()) read.leave();
      now.clear();
    };
  }, [review, port, noted, onScreen, run.generation]);
  const refresh = useCallback(async () => {
    await find();
    await Promise.all([...joined.current.values()].map((read) => read.fresh()));
  }, [find]);
  // A live board's save result lands at once; the next read replaces it (no wait for the poll).
  const accept = useCallback((path: string, file: ReviewFile) => {
    setFiles((prev) => (prev[path] === file ? prev : { ...prev, [path]: file }));
  }, []);
  // A board with more than one review version carries text edits ('s ✎ on its label).
  const edited = new Set(Object.entries(files).filter(([, f]) => f.versions.length > 1).map(([path]) => path));
  // the newest review version of each board file with saved text edits, for its picture.
  const shownVersion = useCallback((path: string) => {
    const file = files[path];
    const latest = file && file.versions.length > 1 ? file.versions.at(-1) : undefined;
    return latest ? {
      review: { version: latest.number, sourceHash: latest.source_hash },
      texts: Object.entries(latest.texts ?? {}).map(([key, text]) => ({ key, text })),
    } : null;
  }, [files]);
  return { notes: runNotes(run, root, files), edited, refresh, accept, shownVersion };
}
