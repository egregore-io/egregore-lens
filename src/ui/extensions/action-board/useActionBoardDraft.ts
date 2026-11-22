import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { draftEditorFor, isDraftDirty, reconcileDraftEditor, type DraftEditor } from "./actionBoardDraft";
import type { ActionBoardSelection } from "./actionBoardStore";
import type { ActionItem } from "./actionBoardModel";

type DraftSession = {
  nextRevision(): number;
  read(): DraftEditor;
  subscribe(listener: () => void): () => void;
  update(change: (value: DraftEditor) => DraftEditor): void;
};
type TaskDrafts = Map<string, DraftSession>;

// A draft is private to this renderer, runtime and board instance. Keep only
// unsaved or in-flight work when the user leaves the panel.
const retained = new WeakMap<object, WeakMap<ActionBoardSelection, TaskDrafts>>();

function taskDrafts(runtime: object, selection: ActionBoardSelection): TaskDrafts {
  let boards = retained.get(runtime);
  if (!boards) {
    boards = new WeakMap();
    retained.set(runtime, boards);
  }
  let tasks = boards.get(selection);
  if (!tasks) {
    tasks = new Map();
    boards.set(selection, tasks);
  }
  return tasks;
}

function createDraftSession(tasks: TaskDrafts, id: string | null) {
  let current = draftEditorFor(null);
  let revision = 0;
  const listeners = new Set<() => void>();
  const session: DraftSession = {
    nextRevision: () => ++revision,
    read: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(change: (value: DraftEditor) => DraftEditor) {
      const next = change(current);
      if (next === current) return;
      current = next;
      if (id) {
        if (isDraftDirty(next) || next.saves.length) tasks.set(id, session);
        else if (tasks.get(id) === session) tasks.delete(id);
      }
      for (const listener of listeners) listener();
    },
  };
  return session;
}

export function useActionBoardDraft(selection: ActionBoardSelection, item: ActionItem | null) {
  const runtime = useLensRuntimeOptional();
  const id = item?.id ?? null;
  const session = useMemo(() => {
    const tasks = taskDrafts(runtime ?? selection, selection);
    return (id && tasks.get(id)) || createDraftSession(tasks, id);
  }, [runtime, selection, id]);
  const editor = useSyncExternalStore(session.subscribe, session.read, session.read);
  useLayoutEffect(() => {
    session.update((current) => reconcileDraftEditor(current, item));
  }, [session, item]);
  return { editor, session };
}
