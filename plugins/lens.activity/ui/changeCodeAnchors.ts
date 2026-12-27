import type {
  CommentEntryView,
  CommentFilePlacement,
  CommentFileRevision,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import { relocate, splitLines } from "@/threads/fileAnchors";
import type { DiffLine, FileDiff } from "./changesStore";

export const CODE_ANCHOR_MAX_CHARS = 6000;
// Newline and tab are the only control characters an anchor may hold.
// eslint-disable-next-line no-control-regex
const UNSTORABLE_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

export type ChangeFileThread = Readonly<{
  thread: CommentThreadView;
  latest: CommentEntryView | null;
  /** Latest timestamp (ms) of any local user entry in this thread, if known. */
  latestUserEntryAt?: number | null;
}>;

export type ChangeOwnershipContext = Readonly<{
  oid: string;
  headOid: string;
  branchTipOid?: string | null;
  branch: string | null;
  commitOids?: readonly string[];
  startedAt: number;
  beganAt?: number;
}>;

export function toEpochMs(ts: number | null | undefined): number {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 1e11 ? Math.round(ts * 1000) : Math.round(ts);
}

function commitMatchesSet(candidate: string, commits: ReadonlySet<string>): boolean {
  const low = candidate.trim().toLowerCase();
  if (low.length < 7) return false;
  if (commits.has(low)) return true;
  for (const oid of commits) {
    if (oid.startsWith(low) || low.startsWith(oid)) return true;
  }
  return false;
}

/**
 * Decide whether a file thread belongs to the currently open change.
 * Primary match: `thread.location.revision.commit` lies in the change's commit range
 * (so comments written on a branch stay with the change after merge).
 * Rebase fallback: when the old commit is gone, a matching branch name with anchored
 * or quoted text keeps the comment on this change so it is never dropped.
 */
export function threadBelongsToChange(
  thread: CommentThreadView,
  placed: PlacedCodeThread,
  context: ChangeOwnershipContext | null,
  fileDiffLoaded: boolean,
): boolean {
  if (!context) return true;
  const rev = thread.location?.revision;
  if (!rev?.commit) return false;
  const commits = new Set<string>();
  for (const oid of context.commitOids ?? []) {
    if (oid) commits.add(oid.toLowerCase());
  }
  if (context.oid) commits.add(context.oid.toLowerCase());
  if (context.headOid) commits.add(context.headOid.toLowerCase());
  if (context.branchTipOid) commits.add(context.branchTipOid.toLowerCase());
  if (commitMatchesSet(rev.commit, commits)) return true;
  if (rev.branch && context.branch && rev.branch === context.branch) {
    if (fileDiffLoaded && (placed.placement === "new_line" || placed.placement === "removed_line")) {
      return true;
    }
    const beganAt = context.beganAt ?? context.startedAt ?? 0;
    if (placed.quote.length > 0 && toEpochMs(thread.createdAt) >= beganAt) {
      return true;
    }
  }
  return false;
}

export type CodeThreadAnchorState = "placed" | "moved" | "edited" | "gone";

export type PlacedCodeThread = Readonly<{
  thread: CommentThreadView;
  latest: CommentEntryView | null;
  latestUserEntryAt: number | null;
  relPath: string;
  absPath: string;
  placement: "new_line" | "removed_line" | "unanchored";
  /** Current 1-based line number on the diff (newLine for new_line, oldLine for removed_line, stored startLine for unanchored). */
  line: number;
  endLine: number;
  state: CodeThreadAnchorState;
  /** Original placed line when the thread moved to a different line. */
  movedFrom: number | null;
  /** Short human note when a line moved, was edited, or went away. */
  note: string | null;
  /** Quoted anchor text from the comment subject. */
  quote: string;
}>;

export type PlacedChangeFileComments = Readonly<{
  byNewLine: ReadonlyMap<number, readonly PlacedCodeThread[]>;
  byRemovedLine: ReadonlyMap<number, readonly PlacedCodeThread[]>;
  unanchored: readonly PlacedCodeThread[];
  all: readonly PlacedCodeThread[];
}>;

/** Combine a repository root and relative POSIX path into a normalized absolute path, or null if unsafe. */
export function resolveChangeFilePath(
  repoPath: string | null | undefined,
  relPath: string | null | undefined,
): string | null {
  const root = (repoPath || "").trim().replace(/\/+$/, "");
  const rel = (relPath || "").trim();
  if (!root.startsWith("/") || !rel || rel.startsWith("/") || rel.includes("\\")) return null;
  const parts = rel.split("/").filter((segment) => segment && segment !== ".");
  if (!parts.length || parts.some((segment) => segment === "..")) return null;
  return `${root}/${parts.join("/")}`;
}

function normalizeWs(line: string): string {
  return line.replace(/\s+/g, " ").trim();
}

function anchorLinesOf(anchor: string): string[] {
  const lines = splitLines(anchor);
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type DiffLineRef = { lineNum: number; text: string; kind: DiffLine["kind"] };

function collectHunkSideLines(file: FileDiff, side: "new" | "removed"): DiffLineRef[][] {
  const groups: DiffLineRef[][] = [];
  for (const hunk of file.hunks) {
    const group: DiffLineRef[] = [];
    for (const line of hunk.lines) {
      if (side === "new") {
        if ((line.kind === "context" || line.kind === "add" || line.kind === "moved_to") && line.newLine != null) {
          group.push({ lineNum: line.newLine, text: line.text, kind: line.kind });
        }
      } else if ((line.kind === "del" || line.kind === "moved_from") && line.oldLine != null) {
        group.push({ lineNum: line.oldLine, text: line.text, kind: line.kind });
      }
    }
    if (group.length > 0) groups.push(group);
  }
  return groups;
}

function findAnchorMatchInGroups(
  groups: readonly DiffLineRef[][],
  targetLines: readonly string[],
  refLine: number,
  relaxedWs: boolean,
): { startLine: number; endLine: number } | null {
  const height = targetLines.length;
  if (height === 0) return null;
  const compare = (a: string, b: string) =>
    relaxedWs ? normalizeWs(a) === normalizeWs(b) : a === b;

  let best: { startLine: number; endLine: number; distance: number } | null = null;
  for (const group of groups) {
    if (group.length < height) continue;
    for (let i = 0; i <= group.length - height; i += 1) {
      let ok = true;
      for (let j = 0; j < height; j += 1) {
        if (!compare(group[i + j]!.text, targetLines[j]!)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const startLine = group[i]!.lineNum;
      const endLine = group[i + height - 1]!.lineNum;
      const distance = Math.abs(startLine - refLine);
      if (!best || distance < best.distance) {
        best = { startLine, endLine, distance };
      }
    }
  }
  return best ? { startLine: best.startLine, endLine: best.endLine } : null;
}

function relocateInNewHunks(
  groups: readonly DiffLineRef[][],
  anchor: string,
  quote: string | undefined,
  refLine: number,
  height: number,
): { startLine: number; endLine: number; state: "placed" | "edited" } | null {
  let best: { startLine: number; endLine: number; state: "placed" | "edited"; distance: number } | null = null;
  for (const group of groups) {
    const texts = group.map((item) => item.text);
    const localStart = Math.max(
      1,
      Math.min(texts.length, group.findIndex((item) => item.lineNum >= refLine) + 1 || 1),
    );
    const localEnd = Math.min(texts.length, localStart + Math.max(height - 1, 0));
    const placed = relocate({
      anchor,
      start_line: localStart,
      end_line: localEnd,
      old_lines: null,
      new_lines: texts,
      quote: quote ?? null,
      block: "code",
    });
    if (placed.state === "drifted") continue;
    const startRef = group[placed.start_line - 1];
    const endRef = group[Math.min(group.length - 1, placed.end_line - 1)];
    if (!startRef || !endRef) continue;
    const distance = Math.abs(startRef.lineNum - refLine);
    if (
      !best ||
      (placed.state === "placed" && best.state !== "placed") ||
      (placed.state === best.state && distance < best.distance)
    ) {
      best = {
        startLine: startRef.lineNum,
        endLine: endRef.lineNum,
        state: placed.state,
        distance,
      };
    }
  }
  return best ? { startLine: best.startLine, endLine: best.endLine, state: best.state } : null;
}

/**
 * Place a file's Lens comment threads onto the current diff hunks.
 * A thread whose line moved follows its text to the new line; a thread whose
 * line was edited stays attached as edited; a thread whose line was deleted
 * or moved outside the diff is NEVER dropped — it stays visible on the removed
 * line or in the file's unanchored list with its original anchor quote.
 */
export function placeFileThreadsOnDiff(
  relPath: string,
  absPath: string,
  file: FileDiff | null,
  threads: readonly ChangeFileThread[],
): PlacedChangeFileComments {
  const byNewLine = new Map<number, PlacedCodeThread[]>();
  const byRemovedLine = new Map<number, PlacedCodeThread[]>();
  const unanchored: PlacedCodeThread[] = [];
  const all: PlacedCodeThread[] = [];

  const newGroups = file ? collectHunkSideLines(file, "new") : [];
  const removedGroups = file ? collectHunkSideLines(file, "removed") : [];

  const pushMap = (map: Map<number, PlacedCodeThread[]>, key: number, item: PlacedCodeThread) => {
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };

  for (const { thread, latest, latestUserEntryAt } of threads) {
    const resolvedUserAt =
      latestUserEntryAt !== undefined
        ? latestUserEntryAt
        : latest && latest.author.kind === "user"
          ? toEpochMs(latest.createdAt)
          : null;
    const loc = thread.location;
    const anchor = (loc?.anchor ?? "").trim() ? loc!.anchor : (loc?.quote ?? "");
    const quote = (loc?.quote || loc?.anchor || "").trim();
    const placedStart = loc?.placedStartLine ?? loc?.startLine ?? 1;
    const currentStart = loc?.startLine ?? placedStart;
    const currentEnd = Math.max(currentStart, loc?.endLine ?? currentStart);
    const targetLines = anchor ? anchorLinesOf(anchor) : [];

    // 1. Exact or whitespace-normalized anchor match on current new-side lines (also catches moved_to).
    const exactMatch =
      targetLines.length > 0
        ? findAnchorMatchInGroups(newGroups, targetLines, currentStart, false) ??
          findAnchorMatchInGroups(newGroups, targetLines, currentStart, true)
        : null;

    if (exactMatch) {
      const moved = exactMatch.startLine !== placedStart;
      const item: PlacedCodeThread = {
        thread,
        latest,
        latestUserEntryAt: resolvedUserAt,
        relPath,
        absPath,
        placement: "new_line",
        line: exactMatch.startLine,
        endLine: exactMatch.endLine,
        state: moved ? "moved" : "placed",
        movedFrom: moved ? placedStart : null,
        note: moved ? `Moved from line ${placedStart}` : null,
        quote,
      };
      pushMap(byNewLine, item.line, item);
      all.push(item);
      continue;
    }

    // 2. Fuzzy/edited relocation via Lens's shared file anchor algorithm over current hunks.
    const relocated =
      anchor && newGroups.length > 0
        ? relocateInNewHunks(newGroups, anchor, loc?.quote, currentStart, targetLines.length || 1)
        : null;

    if (relocated) {
      const moved = relocated.startLine !== placedStart;
      const state: CodeThreadAnchorState =
        relocated.state === "edited" ? "edited" : moved ? "moved" : "placed";
      const item: PlacedCodeThread = {
        thread,
        latest,
        latestUserEntryAt: resolvedUserAt,
        relPath,
        absPath,
        placement: "new_line",
        line: relocated.startLine,
        endLine: relocated.endLine,
        state,
        movedFrom: moved ? placedStart : null,
        note:
          state === "edited"
            ? moved
              ? `Edited and moved from line ${placedStart}`
              : "Its text was edited"
            : moved
              ? `Moved from line ${placedStart}`
              : null,
        quote,
      };
      pushMap(byNewLine, item.line, item);
      all.push(item);
      continue;
    }

    // 3. Removed line in this diff (deleted line keeps its thread right where it stood).
    const removedMatch =
      targetLines.length > 0
        ? findAnchorMatchInGroups(removedGroups, targetLines, currentStart, false) ??
          findAnchorMatchInGroups(removedGroups, targetLines, currentStart, true)
        : null;

    if (removedMatch) {
      const item: PlacedCodeThread = {
        thread,
        latest,
        latestUserEntryAt: resolvedUserAt,
        relPath,
        absPath,
        placement: "removed_line",
        line: removedMatch.startLine,
        endLine: removedMatch.endLine,
        state: "gone",
        movedFrom: removedMatch.startLine !== placedStart ? placedStart : null,
        note: "Line removed in this change",
        quote,
      };
      pushMap(byRemovedLine, item.line, item);
      all.push(item);
      continue;
    }

    // 4. Completely gone or outside the visible diff hunks: keep the thread visible, never drop it.
    const item: PlacedCodeThread = {
      thread,
      latest,
      latestUserEntryAt: resolvedUserAt,
      relPath,
      absPath,
      placement: "unanchored",
      line: currentStart,
      endLine: currentEnd,
      state: "gone",
      movedFrom: currentStart !== placedStart ? placedStart : null,
      note: loc?.state === "drifted" ? "Its text changed or is gone" : "Line moved or outside this diff",
      quote,
    };
    unanchored.push(item);
    all.push(item);
  }

  return { byNewLine, byRemovedLine, unanchored, all };
}

/** Build a valid Lens file comment placement from a selected new-side line range in a diff. */
export function buildDiffLinePlacement(
  file: FileDiff,
  startLine: number,
  endLine: number,
  revision?: CommentFileRevision,
): { placement: CommentFilePlacement | null; refusal: string | null } {
  const from = Math.min(startLine, endLine);
  const to = Math.max(startLine, endLine);
  const linesByNumber = new Map<number, string>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.kind === "context" || line.kind === "add" || line.kind === "moved_to") && line.newLine != null) {
        linesByNumber.set(line.newLine, line.text);
      }
    }
  }
  const picked: string[] = [];
  for (let n = from; n <= to; n += 1) {
    const text = linesByNumber.get(n);
    if (text !== undefined) picked.push(text);
  }
  if (!picked.length) {
    return { placement: null, refusal: "Those lines are not loaded in this diff." };
  }
  const anchor = picked.join("\n");
  if (!anchor.trim()) {
    return { placement: null, refusal: "Blank lines cannot hold a comment. Choose lines with text." };
  }
  if (anchor.length > CODE_ANCHOR_MAX_CHARS) {
    return {
      placement: null,
      refusal: `These lines are longer than ${CODE_ANCHOR_MAX_CHARS} characters together. Choose fewer lines.`,
    };
  }
  if (UNSTORABLE_CONTROL.test(anchor)) {
    return {
      placement: null,
      refusal: "These lines hold control characters a comment cannot store. Choose other lines.",
    };
  }
  return {
    placement: {
      startLine: from,
      endLine: to,
      block: "code",
      anchor,
      ...(revision ? { revision } : {}),
    },
    refusal: null,
  };
}
