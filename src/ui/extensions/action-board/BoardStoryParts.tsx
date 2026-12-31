// A story card's subtasks (C37 "Stories and subtasks"): derived progress
// (done out of not-dropped) as a bar and a count, the subtasks folded inside
// the card, each opening its own detail, and Add subtask on any top-level
// card. Display only: progress never completes the story.
import { BarFill } from "@/ui/design/motion/Rolls";
import { useState, type KeyboardEvent } from "react";
import { ChevronRight, Plus } from "lucide-react";
import { Input } from "@/ui/design/primitives";
import { actionDisplayTitle, storyProgress, type ActionItem } from "./actionBoardModel";
import { statusStage } from "./ActionBoardShared";
import { boardIntentCurrent, captureBoardIntent, type BoardIntent } from "./actionBoardColumns";

export function StorySubtasks({ story, subtasks, onOpen, onCreate, defaultOpen = false }: {
  story: ActionItem;
  subtasks: readonly ActionItem[];
  onOpen?: (id: string) => void;
  /** Add a subtask with the intent taken when "Add subtask" OPENED (its visit, scope and story). */
  onCreate?: (title: string, intent: BoardIntent) => void;
  /** Revealed from the start (a filter matched one of the subtasks). */
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // A filter that newly matches a subtask reveals it in an already-shown story (not only on mount).
  const [revealedFor, setRevealedFor] = useState(defaultOpen);
  if (defaultOpen !== revealedFor) {
    setRevealedFor(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  // The field carries the intent taken when it OPENED: shown only while that
  // visit is current, and its Enter submits with that intent (never another
  // runtime's, even before a repaint).
  const [addingWith, setAddingWith] = useState<BoardIntent | null>(null);
  // A stale field closes: Lens moved on, or the story moved to another project since it opened.
  const adding = Boolean(addingWith && boardIntentCurrent(addingWith) && addingWith.scope === (story.egregoreProjectId || ""));
  const setAdding = (next: boolean) =>
    setAddingWith(next ? captureBoardIntent(story.egregoreProjectId || "", story.id) : null);
  const title = actionDisplayTitle(story);
  const progress = storyProgress(subtasks);
  if (!progress && !onCreate) return null;
  const add = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") setAdding(false);
    if (event.key !== "Enter") return;
    const value = event.currentTarget.value.trim();
    if (!value || !addingWith) return;
    onCreate?.(value, addingWith);
    event.currentTarget.value = "";
    setAdding(false);
    setOpen(true);
  };
  return (
    <div className="lens-board-story" onPointerDown={(event) => event.stopPropagation()}>
      {progress ? (
        <div className="lens-board-story-head">
          <button
            type="button"
            className="lens-board-story-toggle"
            aria-expanded={open}
            aria-label={`Subtasks of ${title}`}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronRight aria-hidden="true" className="lens-board-story-caret" data-open={open ? "true" : undefined} />
            <span
              className="lens-board-story-bar"
              role="progressbar"
              aria-label={`Subtasks of ${title} done`}
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-valuenow={progress.done}
            >
              <BarFill percent={progress.total ? (progress.done / progress.total) * 100 : 0} />
            </span>
            <span className="lens-board-story-count">{progress.allDropped ? "All dropped" : `${progress.done}/${progress.total}`}</span>
          </button>
          {onCreate ? (
            <button type="button" className="lens-board-story-add" aria-label={`Add subtask to ${title}`} title="Add subtask" onClick={() => setAdding(true)}>
              <Plus aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : onCreate ? (
        <button type="button" className="lens-board-story-add lens-board-story-add--bare" aria-label={`Add subtask to ${title}`} title="Add subtask" onClick={() => setAdding(true)}>
          <Plus aria-hidden="true" />
        </button>
      ) : null}
      {adding ? (
        <Input autoFocus aria-label="Subtask title" placeholder="Subtask title" className="lens-board-story-input" onKeyDown={add} onBlur={() => setAdding(false)} />
      ) : null}
      {open && progress ? (
        <ul className="lens-board-story-list">
          {subtasks.map((subtask) => {
            const name = actionDisplayTitle(subtask);
            return (
              <li key={subtask.id} className="lens-board-story-row">
                <span className="lens-project-action-dot" data-stage={statusStage(subtask.status, subtask.egregoreProjectId)} aria-hidden="true" />
                <button type="button" className="lens-board-story-row-title" aria-label={`Open ${name}`} title={name} onClick={() => onOpen?.(subtask.id)}>
                  {name}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
