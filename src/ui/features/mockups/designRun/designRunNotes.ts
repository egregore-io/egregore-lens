// T-1561 5.1: a run's notes, read from the review store (C39) per board file. There is no
// second note store: every note is an ordinary review mark on one board's file, so it stays
// bound to that exact revision, screen, state and review version.
import { useCallback, useEffect, useRef, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { reviewEntryAuthor } from "@/ui/features/explorer/review/reviewAuthor";
import type { ReviewFile } from "@/runtime/types/reviews";
import { runRevision, type DesignRunManifest, type DesignRunSelection } from "./designRunModel";

export type RunNote = {
  threadId: string;
  path: string;
  number: number;
  /** Every board that shows this file (desktop and phone can share one). */
  boards: DesignRunSelection[];
  author: string;
  /** T-1765: the first entry is a person's (the dock's "Mine"); replies carry their author kind. */
  authorType: "user" | "agent";
  body: string;
  replies: { author: string; authorType: "user" | "agent"; body: string }[];
  /** T-1765: the marked element's own text (the off-screen cue names it). */
  quote: string;
  /** T-1773: the marked element's review key (Edit element selects it). */
  key?: string | null;
  resolved: boolean;
  sent: boolean;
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
          number: mark.number,
          boards,
          author: by.author,
          authorType: by.authorType,
          body: first?.body ?? "",
          replies: rest.map((e) => ({ ...reviewEntryAuthor(e.author), body: e.body })),
          quote: mark.quote ?? "",
          key: mark.key ?? null,
          resolved: mark.thread.state === "closed",
          sent: mark.sent,
          version: mark.version,
          rect: mark.rect as [number, number, number, number],
        });
      }
    }
  }
  return notes;
}

/** "C3 / Accounts · Empty" (V2's locate link). */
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
 * T-1764: the run's board files that have a `.review.json` sidecar beside them (the review store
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

const POLL_MS = 6000;

export function useRunNotes(run: DesignRunManifest, root: string) {
  const runtime = useLensRuntimeOptional();
  const review = runtime?.comments?.review;
  const readTree = runtime?.workspace?.readTree;
  const [files, setFiles] = useState<Record<string, ReviewFile>>({});
  const generation = useRef(0);
  // T-1764: notes live beside each board's own file. One read of the run's root (always there),
  // deep enough for its board folders; never a `revisions/` folder a plain folder does not have.
  const entries = boardEntries(run).join("\n");
  const refresh = useCallback(async () => {
    if (!review || !readTree) return;
    const mine = ++generation.current;
    const list = entries ? entries.split("\n") : [];
    if (!list.length) return;
    const tree = await readTree(root, { maxDepth: boardTreeDepth(list) }).catch(() => null);
    const paths = reviewedBoards((tree as { root?: TreeNode } | null)?.root, root, list);
    const read = await Promise.all(paths.map((path) => review.open(path).then((f) => [path, f] as const).catch(() => null)));
    if (mine !== generation.current) return;
    setFiles(Object.fromEntries(read.filter((x): x is readonly [string, ReviewFile] => Boolean(x))));
  }, [review, readTree, root, entries]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, POLL_MS);
    return () => {
      generation.current++;
      window.clearInterval(timer);
    };
  }, [refresh, run.generation]);
  // A live board's save result lands at once; the next read replaces it (no wait for the poll).
  const accept = useCallback((path: string, file: ReviewFile) => {
    setFiles((prev) => (prev[path] === file ? prev : { ...prev, [path]: file }));
  }, []);
  // A board with more than one review version carries text edits (V2's ✎ on its label).
  const edited = new Set(Object.entries(files).filter(([, f]) => f.versions.length > 1).map(([path]) => path));
  // T-1576: the newest review version of each board file with saved text edits, for its picture.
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
