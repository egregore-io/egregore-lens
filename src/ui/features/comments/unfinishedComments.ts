import { useMemo, useSyncExternalStore } from "react";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { commentDraftKey, inWords, NO_DRAFTS, NO_FILES, readCommentDraft, readDraftFiles } from "./commentDrafts";
import { keptCommentSeat } from "./commentPanelState";
import { blockKey, type FileCommentFocus, type FileCommentPlace } from "./fileComments";
import type { FileCommentMark } from "./useFileComments";
import { subjectIdentity } from "./useCommentThreads";

/**
 * The part of a file's comments a placement stands for. A draft, a chosen reply
 * and an open composer belong to it: its identity when it has one (rendered
 * view), else its section, its own lines and words.
 */
export function placeScope({ block, choice, originalOnly, placement, scope, threadAlias }: FileCommentPlace): string {
  if (scope) return scope;
  if (originalOnly) return `original:${threadAlias}`;
  if (choice) return `choice:${choice.id}`;
  const section = block.row ? "row:" : block.inner ? "table:" : block.part ? "part:" : "";
  const ownLines = placement.startLine !== block.start || placement.endLine !== block.end
    ? `@${placement.startLine}-${placement.endLine}`
    : "";
  return `${section}${blockKey(block)}${ownLines}${placement.quote ? `#${placement.quote}` : ""}`;
}

/** Text typed for a comment and not saved yet, and where to go on with it. */
export type UnfinishedComment = Readonly<{ key: string; text: string; quote: string; focus: FileCommentFocus }>;

const nothing = () => () => undefined;

/** What is half written in a file's comments, apart from what the open panel already shows. */
export function useUnfinishedComments(
  port: CommentsPort | null,
  path: string | null,
  marks: readonly FileCommentMark[],
  shown: FileCommentFocus | null,
): readonly UnfinishedComment[] {
  const identity = path && port ? subjectIdentity(port, { kind: "file", path } as Parameters<typeof subjectIdentity>[1]) : null;
  const seat = identity && port ? keptCommentSeat(port, identity) : null;
  const drafts = useSyncExternalStore(seat?.subscribe ?? nothing, () => seat?.snapshot().drafts ?? NO_DRAFTS, () => NO_DRAFTS);
  const files = useSyncExternalStore(seat?.subscribe ?? nothing, () => seat?.snapshot().files ?? NO_FILES, () => NO_FILES);
  return useMemo(() => {
    if (!seat || !identity || !path) return [];
    const shownScope = shown?.kind === "place" ? placeScope(shown) : null;
    const shownAliases = shown && shown.kind !== "changes" ? [shown.threadAlias, ...(shown.kind === "place" ? shown.threadAliases ?? [] : [])] : [];
    const found: UnfinishedComment[] = [];
    for (const key of new Set([...Object.keys(drafts), ...Object.keys(files)])) {
      const text = inWords(readCommentDraft(drafts, key), readDraftFiles(files, key)).trim();
      if (!text) continue;
      const mark = marks.find(({ thread }) => commentDraftKey(identity, thread.id) === key);
      if (mark) {
        const { alias, location } = mark.thread;
        if (!shownAliases.includes(alias)) {
          found.push({ key, text, quote: location?.quote || location?.anchor || "", focus: { kind: "thread", path, threadAlias: alias } });
        }
        continue;
      }
      for (const [scope, place] of seat.places) {
        if (scope === shownScope || commentDraftKey(`${identity}#${scope}`, null) !== key) continue;
        found.push({ key, text, quote: place.placement.quote || place.placement.anchor, focus: { ...place, intent: "create", begun: {} } });
      }
    }
    return found;
  }, [drafts, files, identity, marks, path, seat, shown]);
}
